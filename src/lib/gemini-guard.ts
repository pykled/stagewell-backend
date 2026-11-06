/**
 * Gemini spend guard: daily ceilings + circuit breaker.
 *
 * Why this exists: on 2026-11-05 a Gemini key was drained with auto-reload on.
 * Nothing in the backend could stop spend by itself. This module makes the
 * process refuse to call Gemini once any of these trips:
 *
 *   - daily request ceiling   (GEMINI_DAILY_REQUEST_CEILING, counts SUCCESSFUL generations)
 *   - daily attempt ceiling   (GEMINI_DAILY_ATTEMPT_CEILING, counts every HTTP attempt; higher)
 *   - daily cost ceiling      (GEMINI_DAILY_COST_CEILING_USD, estimated from successes)
 *   - circuit breaker         (GEMINI_BREAKER_THRESHOLD consecutive 402/403/429)
 *
 * Why two request-style ceilings (Checker MED-1, 2026-11-06): when every
 * attempt counted toward the one 400/day ceiling, a single free account could
 * replay a safety-blocked photo (refunded, so it costs nothing) until staging
 * was paused for every paying user. Failed attempts now only move the much
 * higher attempt ceiling, and the route additionally caps refunded attempts per
 * user and per IP per day (routes/stage.ts).
 *
 * State is in-memory (single Railway instance) and seeded from the
 * `generations` table on the first request of each UTC day so a restart cannot
 * reset the counters. When a ceiling or the breaker trips, /api/stage answers
 * 503 and ONE Discord alert per (day, reason) is posted.
 *
 * Billing failures (402 payment / 403 suspended-or-leaked) open the breaker for
 * GEMINI_BREAKER_BILLING_COOLDOWN_MS (default 6 h); 429 opens it for
 * GEMINI_BREAKER_COOLDOWN_MS (default 10 min). After the cooldown exactly one
 * request is allowed through (half-open); success closes the breaker, failure
 * re-opens it.
 */
import type { ImageSize } from "./gemini";

export type GuardReason = "daily_requests" | "daily_attempts" | "daily_cost" | "breaker_open" | "manual";

export interface GuardOptions {
  /** Max successful generations per UTC day. */
  dailyRequestCeiling: number;
  /** Max HTTP attempts (successes + failures) per UTC day. Defaults to 3 × dailyRequestCeiling. */
  dailyAttemptCeiling?: number;
  dailyCostCeilingUsd: number;
  costUsd: Record<ImageSize, number>;
  breakerThreshold: number;
  breakerCooldownMs: number;
  breakerBillingCooldownMs: number;
  now?: () => number;
  /** Fire-and-forget alert sink. */
  alert?: (message: string) => void | Promise<unknown>;
}

export interface GuardSnapshot {
  day: string;
  /** Successful generations today. */
  requests: number;
  /** HTTP attempts today (successes + failures). */
  attempts: number;
  estimatedCostUsd: number;
  consecutiveFailures: number;
  breakerOpenUntil: number | null;
  tripped: GuardReason | null;
  ceilings: { requests: number; attempts: number; costUsd: number };
}

export type GuardDecision = { ok: true; halfOpen: boolean } | { ok: false; reason: GuardReason; retryAfterS: number | null };

export const BILLING_STATUSES = new Set([402, 403]);
export const BREAKER_STATUSES = new Set([402, 403, 429]);

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class GeminiGuard {
  private day: string;
  private requests = 0;
  private attempts = 0;
  private costUsd = 0;
  private readonly attemptCeiling: number;
  private consecutive = 0;
  private openUntil: number | null = null;
  private halfOpenInFlight = false;
  private manual: boolean = false;
  private readonly alerted = new Set<string>();
  private readonly now: () => number;
  private readonly alertSink: (message: string) => void | Promise<unknown>;

  constructor(public readonly opts: GuardOptions) {
    this.now = opts.now ?? Date.now;
    this.alertSink = opts.alert ?? (() => undefined);
    this.attemptCeiling = opts.dailyAttemptCeiling ?? opts.dailyRequestCeiling * 3;
    this.day = utcDay(this.now());
  }

  /** Called by the route on the first request of a day with counts from `generations`. */
  seed(counts: { requests: number; attempts?: number; costUsd: number }): void {
    this.rollover();
    this.requests = Math.max(this.requests, counts.requests);
    this.attempts = Math.max(this.attempts, counts.attempts ?? counts.requests);
    this.costUsd = Math.max(this.costUsd, counts.costUsd);
  }

  /** True when `seed()` has not run for the current day. */
  needsSeed(seededDay: string | null): boolean {
    this.rollover();
    return seededDay !== this.day;
  }

  get currentDay(): string {
    this.rollover();
    return this.day;
  }

  private rollover(): void {
    const d = utcDay(this.now());
    if (d !== this.day) {
      this.day = d;
      this.requests = 0;
      this.attempts = 0;
      this.costUsd = 0;
      this.alerted.clear();
      // The breaker and the consecutive-failure count deliberately survive the day change.
    }
  }

  costFor(size: ImageSize): number {
    return this.opts.costUsd[size] ?? this.opts.costUsd["1K"];
  }

  /** Decide whether another Gemini attempt may start. Does not record anything. */
  check(): GuardDecision {
    this.rollover();
    if (this.manual) return { ok: false, reason: "manual", retryAfterS: null };
    if (this.requests >= this.opts.dailyRequestCeiling) return { ok: false, reason: "daily_requests", retryAfterS: this.secondsToNextDay() };
    if (this.attempts >= this.attemptCeiling) return { ok: false, reason: "daily_attempts", retryAfterS: this.secondsToNextDay() };
    if (this.costUsd >= this.opts.dailyCostCeilingUsd) return { ok: false, reason: "daily_cost", retryAfterS: this.secondsToNextDay() };
    if (this.openUntil !== null) {
      const t = this.now();
      if (t < this.openUntil) return { ok: false, reason: "breaker_open", retryAfterS: Math.ceil((this.openUntil - t) / 1000) };
      // Cooldown elapsed: let exactly one probe through.
      if (this.halfOpenInFlight) return { ok: false, reason: "breaker_open", retryAfterS: 5 };
      return { ok: true, halfOpen: true };
    }
    return { ok: true, halfOpen: false };
  }

  /** Record that an HTTP attempt is about to be made. Returns the decision so callers can abort. */
  beginAttempt(): GuardDecision {
    const d = this.check();
    if (!d.ok) {
      this.notify(d.reason);
      return d;
    }
    if (d.halfOpen) this.halfOpenInFlight = true;
    this.attempts += 1;
    if (this.attempts >= this.attemptCeiling) this.notify("daily_attempts");
    return d;
  }

  /** Record a successful generation: the only thing that moves the request and cost ceilings. */
  recordSuccess(size: ImageSize): void {
    this.rollover();
    this.consecutive = 0;
    this.openUntil = null;
    this.halfOpenInFlight = false;
    this.requests += 1;
    if (this.requests >= this.opts.dailyRequestCeiling) this.notify("daily_requests");
    this.costUsd += this.costFor(size);
    if (this.costUsd >= this.opts.dailyCostCeilingUsd) this.notify("daily_cost");
  }

  /** Record a failed attempt. Only 402/403/429 count toward the breaker. */
  recordFailure(status: number | undefined): void {
    this.rollover();
    this.halfOpenInFlight = false;
    if (status === undefined || !BREAKER_STATUSES.has(status)) {
      // Network / 5xx / timeouts: not a billing signal, do not touch the breaker.
      return;
    }
    this.consecutive += 1;
    const wasOpen = this.openUntil !== null;
    if (this.consecutive >= this.opts.breakerThreshold || wasOpen) {
      const cooldown = BILLING_STATUSES.has(status) ? this.opts.breakerBillingCooldownMs : this.opts.breakerCooldownMs;
      this.openUntil = this.now() + cooldown;
      this.notify("breaker_open", `status=${status} consecutive=${this.consecutive} cooldown_s=${Math.round(cooldown / 1000)}`);
    }
  }

  /** Operator switch: stop all Gemini calls until reset() or restart. */
  trip(): void {
    this.manual = true;
    this.notify("manual");
  }

  /** Clear the breaker and the manual trip (not the daily counters). */
  reset(): void {
    this.manual = false;
    this.openUntil = null;
    this.consecutive = 0;
    this.halfOpenInFlight = false;
  }

  snapshot(): GuardSnapshot {
    this.rollover();
    const d = this.check();
    return {
      day: this.day,
      requests: this.requests,
      attempts: this.attempts,
      estimatedCostUsd: Number(this.costUsd.toFixed(4)),
      consecutiveFailures: this.consecutive,
      breakerOpenUntil: this.openUntil,
      tripped: d.ok ? null : d.reason,
      ceilings: { requests: this.opts.dailyRequestCeiling, attempts: this.attemptCeiling, costUsd: this.opts.dailyCostCeilingUsd },
    };
  }

  private secondsToNextDay(): number {
    const t = this.now();
    const next = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), new Date(t).getUTCDate() + 1);
    return Math.max(1, Math.ceil((next - t) / 1000));
  }

  private notify(reason: GuardReason, extra = ""): void {
    const key = reason === "breaker_open" ? `${reason}:${this.openUntil ?? ""}` : `${this.day}:${reason}`;
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    const s = this.snapshot();
    const text =
      `🛑 Stagewell Gemini guard tripped: **${reason}** ${extra}`.trim() +
      `\nday=${s.day} successes=${s.requests}/${s.ceilings.requests} attempts=${s.attempts}/${s.ceilings.attempts} est_cost=$${s.estimatedCostUsd.toFixed(2)}/$${s.ceilings.costUsd}` +
      `\n/api/stage now returns 503 until ${reason === "breaker_open" ? "the cooldown ends" : reason === "manual" ? "reset" : "00:00 UTC"}.` +
      ` Check Google Cloud billing before raising any ceiling.`;
    console.error(`[GeminiGuard] tripped reason=${reason} ${extra} successes=${s.requests} attempts=${s.attempts} est_cost_usd=${s.estimatedCostUsd.toFixed(2)}`);
    try {
      void Promise.resolve(this.alertSink(text)).catch(() => undefined);
    } catch {
      /* never let an alert failure break a request */
    }
  }
}
