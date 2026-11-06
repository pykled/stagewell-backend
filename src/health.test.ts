/**
 * /health is public. It may say that staging is paused (the daily health check
 * needs that) but must not say WHY: the reason tells an attacker whether their
 * ceiling or breaker attack worked (Checker LOW-3).
 */
import { describe, expect, test, afterEach } from "bun:test";
import app from "./index";
import { geminiGuard } from "./lib/gemini";

describe("GET /health", () => {
  afterEach(() => geminiGuard.reset());

  test("reports status ok and a staging state, never the guard reason or counters", async () => {
    geminiGuard.trip();
    const res = await app.fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.staging).toBe("paused");
    expect(body).not.toHaveProperty("staging_reason");
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/manual|daily_|breaker|requests|attempts|cost/);
  });

  test("after reset the pause clears", async () => {
    const res = await app.fetch(new Request("http://localhost/health"));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.staging).not.toBe("paused");
  });
});
