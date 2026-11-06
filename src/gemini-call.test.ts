import { describe, expect, test } from "bun:test";
import { generateStagedImage, assertKeyNotInUrl, buildGeminiUrl, GeminiError, GEMINI_HOST } from "./lib/gemini";
import { GeminiGuard } from "./lib/gemini-guard";

// Synthetic key; never valid.
const FAKE_KEY = "AIza" + "T".repeat(35);
const IMG = Buffer.from("fake").toString("base64");

function guard(over: Partial<ConstructorParameters<typeof GeminiGuard>[0]> = {}) {
  const alerts: string[] = [];
  const g = new GeminiGuard({
    dailyRequestCeiling: 100,
    dailyCostCeilingUsd: 100,
    costUsd: { "1K": 0.067, "2K": 0.101 },
    breakerThreshold: 3,
    breakerCooldownMs: 60_000,
    breakerBillingCooldownMs: 60_000,
    alert: (m) => { alerts.push(m); },
    ...over,
  });
  return { g, alerts };
}

type Call = { url: string; init: RequestInit };

function fakeFetch(responses: Array<{ status: number; body: unknown } | Error>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("no more fake responses");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

const okBody = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "QUJD" } }] } }] };
const noSleep = async () => undefined;

describe("Gemini request shape", () => {
  test("URL has no query string and the key travels only in x-goog-api-key", async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: okBody }]);
    const { g } = guard();
    const r = await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "2K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    expect(r.attempts).toBe(1);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url.startsWith(`${GEMINI_HOST}/v1beta/models/`)).toBe(true);
    expect(call.url).not.toContain("?");
    expect(call.url).not.toContain(FAKE_KEY);
    const headers = call.init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(FAKE_KEY);
    expect(String(call.init.body)).not.toContain(FAKE_KEY);
    expect(String(call.init.body)).toContain('"imageSize":"2K"');
  });

  test("assertKeyNotInUrl refuses query strings, embedded keys and foreign hosts", () => {
    expect(() => assertKeyNotInUrl(buildGeminiUrl("gemini-x"), FAKE_KEY)).not.toThrow();
    expect(() => assertKeyNotInUrl(`${GEMINI_HOST}/v1beta/models/m:generateContent?key=${FAKE_KEY}`, FAKE_KEY)).toThrow(GeminiError);
    expect(() => assertKeyNotInUrl(`${GEMINI_HOST}/v1beta/models/m:generateContent?alt=json`, FAKE_KEY)).toThrow(/query string/);
    expect(() => assertKeyNotInUrl(`${GEMINI_HOST}/v1beta/models/${FAKE_KEY}:generateContent`, FAKE_KEY)).toThrow(/found in the request URL/);
    expect(() => assertKeyNotInUrl(`https://evil.example/v1beta/models/m:generateContent`, FAKE_KEY)).toThrow(/unexpected host/);
  });

  test("buildGeminiUrl strips characters that could inject a query", () => {
    expect(buildGeminiUrl("m?key=x#y")).toBe(`${GEMINI_HOST}/v1beta/models/mkeyxy:generateContent`);
  });
});

describe("Gemini retry amplification", () => {
  test("403 never retries, counts toward the breaker, and the error is 'billing'", async () => {
    const { fetch, calls } = fakeFetch([{ status: 403, body: { error: { code: 403, message: `Consumer 'api_key:${FAKE_KEY}' has been suspended.` } } }]);
    const { g } = guard();
    let err: unknown;
    try {
      await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, maxAttempts: 3, sleep: noSleep });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GeminiError);
    const ge = err as GeminiError;
    expect(ge.code).toBe("billing");
    expect(ge.status).toBe(403);
    expect(ge.message).not.toContain(FAKE_KEY); // redacted
    expect(calls).toHaveLength(1);
    expect(g.snapshot().consecutiveFailures).toBe(1);
  });

  test("429 retries once with maxAttempts=2 (default), then succeeds", async () => {
    const { fetch, calls } = fakeFetch([{ status: 429, body: { error: { code: 429, message: "quota" } } }, { status: 200, body: okBody }]);
    const { g } = guard();
    const r = await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    expect(r.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    expect(g.snapshot().attempts).toBe(2);
    expect(g.snapshot().requests).toBe(1); // one success; the failed attempt does not count
    expect(g.snapshot().consecutiveFailures).toBe(0);
  });

  test("5xx storms are bounded by maxAttempts (2 by default, never 3)", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 503, body: { error: { code: 503, message: "overloaded" } } },
      { status: 503, body: { error: { code: 503, message: "overloaded" } } },
      { status: 503, body: { error: { code: 503, message: "overloaded" } } },
    ]);
    const { g } = guard();
    await expect(generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep })).rejects.toBeInstanceOf(GeminiError);
    expect(calls).toHaveLength(2);
  });

  test("a thrown GeminiError carries the number of HTTP attempts made (seed accuracy, Checker LOW-2)", async () => {
    const { fetch } = fakeFetch([
      { status: 503, body: { error: { code: 503, message: "overloaded" } } },
      { status: 503, body: { error: { code: 503, message: "overloaded" } } },
    ]);
    const { g } = guard();
    let err: unknown;
    try {
      await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).attempts).toBe(2);

    // Refused before any HTTP call → 0 attempts.
    g.trip();
    try {
      await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    } catch (e) { err = e; }
    expect((err as GeminiError).attempts).toBe(0);
  });

  test("an open breaker stops the call before any HTTP request and surfaces as 'paused'", async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: okBody }]);
    const { g } = guard({ breakerThreshold: 1 });
    g.beginAttempt(); g.recordFailure(402);
    let err: unknown;
    try {
      await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    } catch (e) { err = e; }
    expect((err as GeminiError).code).toBe("paused");
    expect((err as GeminiError).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("a retry is skipped when the daily attempt ceiling is reached mid-request", async () => {
    const { fetch, calls } = fakeFetch([{ status: 429, body: { error: { code: 429, message: "quota" } } }, { status: 200, body: okBody }]);
    const { g } = guard({ dailyAttemptCeiling: 1 });
    await expect(generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "1K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep })).rejects.toMatchObject({ code: "rate_limited" });
    expect(calls).toHaveLength(1);
  });

  test("success records estimated cost for the size actually requested", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: okBody }]);
    const { g } = guard();
    await generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "2K" }, { fetch, guard: g, apiKey: FAKE_KEY, sleep: noSleep });
    expect(g.snapshot().estimatedCostUsd).toBeCloseTo(0.101, 3);
  });

  test("unsupported sizes (e.g. 4K) are refused before any call", async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: okBody }]);
    const { g } = guard();
    await expect(generateStagedImage({ imageBase64: IMG, mimeType: "image/jpeg", prompt: "p", size: "4K" as unknown as "1K" }, { fetch, guard: g, apiKey: FAKE_KEY })).rejects.toMatchObject({ code: "not_configured" });
    expect(calls).toHaveLength(0);
  });
});
