/**
 * Route-level gates for POST /api/stage that need no Supabase or Gemini:
 * per-IP throttling, the unauthenticated cap, and the spend-guard 503.
 */
import { describe, expect, test, afterEach } from "bun:test";
import { Hono } from "hono";
import {
  stageRouter,
  limiters,
  isUserAttributableFailure,
  refundCapExceeded,
  recordRefundedAttempt,
  releaseReplaySlot,
  REFUND_CAPS,
  PRE_AUTH_RETRY_AFTER_S,
  seedCountsFromRows,
  seedGuardFromDb,
} from "./routes/stage";
import { geminiGuard, GeminiError } from "./lib/gemini";
import { secretMatches, createSmartleadRouter } from "./routes/webhook-smartlead";

const app = new Hono().route("/api/stage", stageRouter);

function post(ip: string, bearer?: string) {
  return app.request("/api/stage", {
    method: "POST",
    headers: { "x-forwarded-for": ip, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
  });
}

describe("POST /api/stage gates", () => {
  afterEach(() => geminiGuard.reset());

  test("missing bearer → 401 before any upstream work", async () => {
    const res = await post("198.51.100.1");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
  });

  test("per-IP minute window returns 429 with Retry-After once exhausted", async () => {
    const ip = "198.51.100.2";
    const max = limiters.ipMinute.max;
    let last = 0;
    for (let i = 0; i < max; i++) last = (await post(ip)).status;
    expect(last).toBe(401);
    const res = await post(ip);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    // Another IP is unaffected.
    expect((await post("198.51.100.3")).status).toBe(401);
  });

  test("a tripped spend guard answers 503 staging_paused for authenticated-looking requests", async () => {
    geminiGuard.trip();
    const res = await post("198.51.100.4", "x".repeat(40));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ error: "staging_paused" });
    // The reason stays in logs / Discord only (Checker LOW-3): the body must not reveal which control tripped.
    expect(body).not.toHaveProperty("reason");
    expect(JSON.stringify(body)).not.toMatch(/manual|daily_|breaker/);
  });

  test("the pre-auth 503 carries one constant Retry-After whatever tripped (Checker LOW-B)", async () => {
    expect(PRE_AUTH_RETRY_AFTER_S).toBe(300);
    // Manual trip: previously no header at all.
    geminiGuard.trip();
    const manual = await post("198.51.100.5", "x".repeat(40));
    expect(manual.status).toBe(503);
    expect(manual.headers.get("Retry-After")).toBe("300");
    geminiGuard.reset();
    // Breaker: previously the cooldown remainder (600 s), which named the reason class.
    for (let i = 0; i < geminiGuard.opts.breakerThreshold; i++) geminiGuard.recordFailure(429);
    const d = geminiGuard.check();
    expect(d.ok).toBe(false);
    const breaker = await post("198.51.100.6", "x".repeat(40));
    expect(breaker.status).toBe(503);
    expect(breaker.headers.get("Retry-After")).toBe("300");
  });

  test("a request with no usable client-IP header is not thrown into a shared bucket (Checker MED-A)", async () => {
    // Before: every such request shared key "unknown" and the 21st got a 429 for everyone.
    const max = limiters.ipMinute.max;
    for (let i = 0; i < max + 5; i++) {
      const res = await app.request("/api/stage", { method: "POST" });
      expect(res.status).toBe(401);
    }
    // A garbage header is just as unresolvable.
    for (let i = 0; i < max + 5; i++) {
      const res = await app.request("/api/stage", { method: "POST", headers: { "x-forwarded-for": "not-an-ip" } });
      expect(res.status).toBe(401);
    }
  });

  test("GET /api/stage health stub still answers", async () => {
    const res = await app.request("/api/stage");
    expect(res.status).toBe(200);
  });
});

describe("Per-user hourly window (Checker MED-2)", () => {
  test("default is 60/h again so a sequential batch of 31+ photos does not stop at photo 31", () => {
    expect(limiters.userHour.max).toBe(60);
    expect(limiters.userHour.windowMs).toBe(60 * 60 * 1000);
  });
});

describe("Refunded-attempt caps (Checker MED-1, MED-B, LOW-A)", () => {
  test("abuse-shaped refunds are capped per free user per day; other users unaffected", () => {
    const u = "user-med1";
    const ip = "198.51.100.50";
    for (let i = 0; i < REFUND_CAPS.free; i++) {
      expect(refundCapExceeded(u, ip, false)).toBe(false);
      recordRefundedAttempt(u, ip);
    }
    expect(refundCapExceeded(u, ip, false)).toBe(true);
    expect(refundCapExceeded("user-other", "198.51.100.51", false)).toBe(false);
  });

  test("a paying user has a much higher per-user cap and is never locked out at the free cap (Checker MED-B)", () => {
    const u = "user-paid";
    const ip = "198.51.100.54";
    expect(REFUND_CAPS.paid).toBeGreaterThanOrEqual(REFUND_CAPS.free * 5);
    for (let i = 0; i < REFUND_CAPS.free; i++) recordRefundedAttempt(u, ip);
    expect(refundCapExceeded(u, ip, false)).toBe(true);
    expect(refundCapExceeded(u, ip, true)).toBe(false);
    for (let i = REFUND_CAPS.free; i < REFUND_CAPS.paid; i++) recordRefundedAttempt(u, ip);
    expect(refundCapExceeded(u, ip, true)).toBe(true); // still bounded
  });

  test("the per-IP cap is advisory for paying users and higher than before (Checker LOW-A: CGNAT / Private Relay)", () => {
    const ip = "198.51.100.52";
    expect(REFUND_CAPS.ip).toBeGreaterThanOrEqual(100);
    for (let i = 0; i < REFUND_CAPS.ip; i++) recordRefundedAttempt(`user-${i}`, ip);
    expect(refundCapExceeded("user-fresh", ip, false)).toBe(true);
    expect(refundCapExceeded("user-fresh", "198.51.100.53", false)).toBe(false);
    // Same carrier NAT egress, authenticated paying user: never blocked by the IP cap.
    expect(refundCapExceeded("user-paid-on-nat", ip, true)).toBe(false);
  });

  test("only abuse-shaped failures count: content block and input-shaped 400s; no_image and service-side 400s do not (Checker MED-B)", () => {
    expect(isUserAttributableFailure(new GeminiError("blocked", "x", 422))).toBe(true);
    // Text-only replies are model flakiness as often as user input.
    expect(isUserAttributableFailure(new GeminiError("no_image", "No image in Gemini response (finishReason=STOP)", 502))).toBe(false);
    // A 400 about the request body is on the caller …
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "Invalid image data", 400))).toBe(true);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "Request contains an invalid argument.", 400))).toBe(true);
    // … a 400 about our key / model / quota / config is not.
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "API key not valid. Please pass a valid API key.", 400))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "API_KEY_INVALID", 400))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "models/foo is not found for API version v1beta", 404))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "imageConfig.imageSize is not supported by this model", 400))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "User location is not supported for the API use.", 400))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "x", 503))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "x"))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("timeout", "x"))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("rate_limited", "x", 429))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("billing", "x", 403))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("paused", "x", 503))).toBe(false);
  });
});

describe("Replays and the hourly cap (Checker LOW-C)", () => {
  test("a replayed request_id gives the hourly slot back only up to the replay limit; beyond it replays eat the hourly budget", () => {
    const u = "user-replay";
    const replayMax = limiters.userReplayHour.max;
    expect(replayMax).toBeGreaterThan(0);
    for (let i = 0; i < replayMax; i++) {
      expect(limiters.userHour.take(u)).toBe(true);
      releaseReplaySlot(u);
      expect(limiters.userHour.count(u)).toBe(0);
    }
    // Replay limit reached: the slot is no longer returned, so the 60/h cap bounds further replays.
    expect(limiters.userHour.take(u)).toBe(true);
    releaseReplaySlot(u);
    expect(limiters.userHour.count(u)).toBe(1);
  });
});

describe("Guard seeding from the generations table (Checker LOW-2)", () => {
  test("attempts come from options.attempts (1 when absent); successes and cost only from succeeded rows", () => {
    const counts = seedCountsFromRows([
      { status: "succeeded", output_size: "2K", options: { attempts: 2 } },
      { status: "refunded", output_size: "1K", options: { attempts: 2 } },
      { status: "running", output_size: "1K", options: null },
      { status: "failed", output_size: null, options: { attempts: "bogus" } },
    ]);
    expect(counts.requests).toBe(1);
    expect(counts.attempts).toBe(6);
    expect(counts.costUsd).toBeCloseTo(geminiGuard.costFor("2K"), 6);
  });

  // Minimal fake of the supabase-js query chain used by the seed.
  const fakeAdmin = (result: { data: unknown[] | null; error: { message: string } | null }) =>
    ({ from: () => ({ select: () => ({ gte: () => ({ limit: async () => result }) }) }) }) as unknown as Parameters<typeof seedGuardFromDb>[0];

  test("a failed seed query fails closed (false) and is retried; a good one seeds and returns true", async () => {
    const before = geminiGuard.snapshot();
    expect(await seedGuardFromDb(fakeAdmin({ data: null, error: { message: "boom" } }))).toBe(false);
    expect(geminiGuard.snapshot().attempts).toBe(before.attempts); // nothing changed, nothing marked seeded
    expect(
      await seedGuardFromDb(fakeAdmin({ data: [{ status: "succeeded", output_size: "1K", options: { attempts: 2 } }], error: null })),
    ).toBe(true);
    expect(geminiGuard.snapshot().requests).toBeGreaterThanOrEqual(1);
    expect(geminiGuard.snapshot().attempts).toBeGreaterThanOrEqual(2);
    // Already seeded for today → true without another query.
    expect(await seedGuardFromDb(fakeAdmin({ data: null, error: { message: "must not be called" } }))).toBe(true);
  });
});

describe("Smartlead webhook auth", () => {
  test("secretMatches is exact and constant-time safe for mismatched lengths", () => {
    expect(secretMatches("abc", "abc")).toBe(true);
    expect(secretMatches("abd", "abc")).toBe(false);
    expect(secretMatches("abcd", "abc")).toBe(false);
    expect(secretMatches(undefined, "abc")).toBe(false);
    expect(secretMatches("abc", "")).toBe(false);
  });

  test("production without a secret → 503; with secret → 401 on mismatch, 200 on match", async () => {
    const noSecret = new Hono().route("/api/smartlead", createSmartleadRouter({ getSecret: () => undefined, isProduction: () => true }));
    expect((await noSecret.request("/api/smartlead/reply", { method: "POST", body: "{}" })).status).toBe(503);

    const withSecret = new Hono().route("/api/smartlead", createSmartleadRouter({ getSecret: () => "s3cret", isProduction: () => true }));
    expect((await withSecret.request("/api/smartlead/reply?secret=wrong", { method: "POST", body: "{}" })).status).toBe(401);
    const ok = await withSecret.request("/api/smartlead/reply?secret=s3cret", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: "OTHER" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, ignored: "OTHER" });
  });

  test("the secret is also accepted in an x-smartlead-secret header so it can stay out of URL logs (Checker INFO)", async () => {
    const r = new Hono().route("/api/smartlead", createSmartleadRouter({ getSecret: () => "s3cret", isProduction: () => true }));
    const ok = await r.request("/api/smartlead/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-smartlead-secret": "s3cret" },
      body: JSON.stringify({ event_type: "OTHER" }),
    });
    expect(ok.status).toBe(200);
    const bad = await r.request("/api/smartlead/reply", { method: "POST", headers: { "x-smartlead-secret": "wrong" }, body: "{}" });
    expect(bad.status).toBe(401);
  });

  test("oversized payloads are rejected", async () => {
    const r = new Hono().route("/api/smartlead", createSmartleadRouter({ getSecret: () => "s", isProduction: () => false }));
    const big = "x".repeat(300 * 1024);
    const res = await r.request("/api/smartlead/reply?secret=s", { method: "POST", headers: { "Content-Length": String(big.length) }, body: big });
    expect(res.status).toBe(413);
  });
});
