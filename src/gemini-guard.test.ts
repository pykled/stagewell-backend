import { describe, expect, test } from "bun:test";
import { GeminiGuard, utcDay } from "./lib/gemini-guard";

function make(over: Partial<ConstructorParameters<typeof GeminiGuard>[0]> = {}, start = Date.UTC(2026, 10, 6, 12, 0, 0)) {
  let t = start;
  const alerts: string[] = [];
  const guard = new GeminiGuard({
    dailyRequestCeiling: 5,
    dailyCostCeilingUsd: 0.25,
    costUsd: { "1K": 0.067, "2K": 0.101 },
    breakerThreshold: 3,
    breakerCooldownMs: 10 * 60_000,
    breakerBillingCooldownMs: 6 * 3_600_000,
    now: () => t,
    alert: (m) => { alerts.push(m); },
    ...over,
  });
  return { guard, alerts, advance: (ms: number) => { t += ms; }, time: () => t };
}

describe("GeminiGuard daily ceilings", () => {
  test("request ceiling trips after N successes and alerts once", () => {
    const { guard, alerts } = make({ dailyCostCeilingUsd: 100 });
    for (let i = 0; i < 5; i++) { expect(guard.beginAttempt().ok).toBe(true); guard.recordSuccess("1K"); }
    const d = guard.beginAttempt();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("daily_requests");
    guard.beginAttempt();
    expect(alerts.filter((a) => a.includes("daily_requests")).length).toBe(1);
    expect(guard.snapshot().tripped).toBe("daily_requests");
  });

  test("cost ceiling trips from successes (2K costs more than 1K)", () => {
    const { guard, alerts } = make({ dailyRequestCeiling: 100 });
    guard.beginAttempt(); guard.recordSuccess("2K"); // 0.101
    guard.beginAttempt(); guard.recordSuccess("2K"); // 0.202
    expect(guard.check().ok).toBe(true);
    guard.beginAttempt(); guard.recordSuccess("1K"); // 0.269 ≥ 0.25
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("daily_cost");
    expect(alerts.some((a) => a.includes("daily_cost"))).toBe(true);
    expect(guard.snapshot().estimatedCostUsd).toBeCloseTo(0.269, 3);
  });

  test("counters reset at the UTC day boundary; retryAfter points at midnight", () => {
    const { guard, advance, time } = make({ dailyCostCeilingUsd: 100 });
    for (let i = 0; i < 5; i++) { guard.beginAttempt(); guard.recordSuccess("1K"); }
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.retryAfterS).toBe(12 * 3600);
    advance(12 * 3600 * 1000 + 1000);
    expect(utcDay(time())).toBe("2026-11-07");
    expect(guard.check().ok).toBe(true);
    expect(guard.snapshot().requests).toBe(0);
  });

  test("seed() raises counters from the DB without lowering them", () => {
    const { guard } = make({ dailyRequestCeiling: 10 });
    guard.beginAttempt(); guard.beginAttempt();
    guard.seed({ requests: 7, costUsd: 0.1 });
    expect(guard.snapshot().requests).toBe(7);
    guard.seed({ requests: 1, costUsd: 0 });
    expect(guard.snapshot().requests).toBe(7);
    expect(guard.needsSeed("2026-11-06")).toBe(false);
    expect(guard.needsSeed(null)).toBe(true);
  });
});

describe("GeminiGuard attempt vs success accounting (Checker MED-1)", () => {
  test("refunded / failed attempts never count toward the daily request ceiling", () => {
    // Checker MED-1 scenario: one free account replays a safety-blocked photo
    // 30×/h. With a 400 ceiling that used to pause staging for everyone in ~13 h.
    const { guard } = make({ dailyRequestCeiling: 400, dailyAttemptCeiling: 100_000 });
    for (let i = 0; i < 400; i++) {
      const d = guard.beginAttempt();
      expect(d.ok).toBe(true);
      guard.recordFailure(undefined); // content block / no_image / network
    }
    expect(guard.check().ok).toBe(true);
    expect(guard.snapshot().requests).toBe(0);
    expect(guard.snapshot().attempts).toBe(400);
  });

  test("only successful generations count toward the request ceiling", () => {
    const { guard, alerts } = make({ dailyRequestCeiling: 3, dailyAttemptCeiling: 100 });
    for (let i = 0; i < 3; i++) { guard.beginAttempt(); guard.recordSuccess("1K"); }
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("daily_requests");
    expect(alerts.filter((a) => a.includes("daily_requests")).length).toBe(1);
  });

  test("a separate, higher attempt ceiling still bounds every HTTP attempt", () => {
    const { guard, alerts } = make({ dailyRequestCeiling: 400, dailyAttemptCeiling: 8 });
    for (let i = 0; i < 8; i++) { expect(guard.beginAttempt().ok).toBe(true); guard.recordFailure(undefined); }
    const d = guard.beginAttempt();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("daily_attempts");
    expect(alerts.filter((a) => a.includes("daily_attempts")).length).toBe(1);
  });

  test("attempt ceiling defaults to 3× the request ceiling and seeds separately", () => {
    const { guard } = make({ dailyRequestCeiling: 10 });
    expect(guard.snapshot().ceilings.attempts).toBe(30);
    guard.seed({ requests: 4, attempts: 9, costUsd: 0.1 });
    expect(guard.snapshot().requests).toBe(4);
    expect(guard.snapshot().attempts).toBe(9);
  });
});

describe("GeminiGuard circuit breaker", () => {
  test("opens after threshold consecutive 429s, half-opens after cooldown, closes on success", () => {
    const { guard, alerts, advance } = make({ dailyRequestCeiling: 100 });
    guard.beginAttempt(); guard.recordFailure(429);
    guard.beginAttempt(); guard.recordFailure(429);
    expect(guard.check().ok).toBe(true);
    guard.beginAttempt(); guard.recordFailure(429);
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) { expect(d.reason).toBe("breaker_open"); expect(d.retryAfterS).toBe(600); }
    expect(alerts.filter((a) => a.includes("breaker_open")).length).toBe(1);

    advance(10 * 60_000 + 1);
    const probe = guard.beginAttempt();
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.halfOpen).toBe(true);
    // A second caller during the probe is still refused.
    expect(guard.check().ok).toBe(false);
    guard.recordSuccess("1K");
    expect(guard.check().ok).toBe(true);
    expect(guard.snapshot().consecutiveFailures).toBe(0);
  });

  test("402/403 use the long billing cooldown and re-open on a failed probe", () => {
    const { guard, advance } = make({ dailyRequestCeiling: 100, breakerThreshold: 2 });
    guard.beginAttempt(); guard.recordFailure(403);
    guard.beginAttempt(); guard.recordFailure(402);
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.retryAfterS).toBe(6 * 3600);
    advance(6 * 3_600_000 + 1);
    expect(guard.beginAttempt().ok).toBe(true); // probe
    guard.recordFailure(403);
    expect(guard.check().ok).toBe(false); // re-opened immediately (wasOpen)
  });

  test("5xx, timeouts and content blocks do not count toward the breaker", () => {
    const { guard } = make({ dailyRequestCeiling: 100, breakerThreshold: 1 });
    guard.beginAttempt(); guard.recordFailure(500);
    guard.beginAttempt(); guard.recordFailure(undefined);
    guard.beginAttempt(); guard.recordFailure(422);
    expect(guard.check().ok).toBe(true);
    expect(guard.snapshot().consecutiveFailures).toBe(0);
  });

  test("manual trip blocks everything until reset", () => {
    const { guard, alerts } = make();
    guard.trip();
    const d = guard.check();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("manual");
    expect(alerts.some((a) => a.includes("manual"))).toBe(true);
    guard.reset();
    expect(guard.check().ok).toBe(true);
  });

  test("alert text never contains anything but counts", () => {
    const { guard, alerts } = make();
    guard.trip();
    expect(alerts[0]).toMatch(/successes=\d+\/\d+ attempts=\d+\/\d+/);
    expect(alerts[0]).not.toMatch(/AIza|AQ\./);
  });
});
