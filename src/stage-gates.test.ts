/**
 * Route-level gates for POST /api/stage that need no Supabase or Gemini:
 * per-IP throttling, the unauthenticated cap, and the spend-guard 503.
 */
import { describe, expect, test, afterEach } from "bun:test";
import { Hono } from "hono";
import { stageRouter, limiters, isUserAttributableFailure, refundCapExceeded, recordRefundedAttempt } from "./routes/stage";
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

describe("Refunded-attempt caps (Checker MED-1)", () => {
  test("user-attributable refunds are capped per user per day; other users unaffected", () => {
    const u = "user-med1";
    const ip = "198.51.100.50";
    for (let i = 0; i < limiters.userRefundDay.max; i++) {
      expect(refundCapExceeded(u, ip)).toBe(false);
      recordRefundedAttempt(u, ip);
    }
    expect(refundCapExceeded(u, ip)).toBe(true);
    expect(refundCapExceeded("user-other", "198.51.100.51")).toBe(false);
  });

  test("refunds are also capped per IP per day (many throwaway accounts, one IP)", () => {
    const ip = "198.51.100.52";
    for (let i = 0; i < limiters.ipRefundDay.max; i++) recordRefundedAttempt(`user-${i}`, ip);
    expect(refundCapExceeded("user-fresh", ip)).toBe(true);
    expect(refundCapExceeded("user-fresh", "198.51.100.53")).toBe(false);
  });

  test("only failures the user controls count (content block, no image, 4xx); outages do not", () => {
    expect(isUserAttributableFailure(new GeminiError("blocked", "x", 422))).toBe(true);
    expect(isUserAttributableFailure(new GeminiError("no_image", "x", 502))).toBe(true);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "x", 400))).toBe(true);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "x", 503))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("upstream_error", "x"))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("timeout", "x"))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("rate_limited", "x", 429))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("billing", "x", 403))).toBe(false);
    expect(isUserAttributableFailure(new GeminiError("paused", "x", 503))).toBe(false);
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

  test("oversized payloads are rejected", async () => {
    const r = new Hono().route("/api/smartlead", createSmartleadRouter({ getSecret: () => "s", isProduction: () => false }));
    const big = "x".repeat(300 * 1024);
    const res = await r.request("/api/smartlead/reply?secret=s", { method: "POST", headers: { "Content-Length": String(big.length) }, body: big });
    expect(res.status).toBe(413);
  });
});
