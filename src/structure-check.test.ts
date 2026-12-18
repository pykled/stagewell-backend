/**
 * 2026-12-17 feedback item 2: structure judge + one retry, and the prompt.
 * All network is faked; nothing here calls Google.
 */
import { describe, expect, test } from "bun:test";
import { buildJudgePrompt, checkStructure, parseJudgeAnswer, FAIL_MIN_CONFIDENCE } from "./lib/structure-check";
import { buildStagingPrompt, GeminiError, ROOM_TYPES, STYLES, type GeminiImageResult } from "./lib/gemini";
import { generateWithStructureGuard, structureCheckRow, STRUCTURE_CHECK_MIN_REMAINING_MS, STRUCTURE_RETRY_MIN_REMAINING_MS } from "./routes/stage";

const FAKE_KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAK";
const IMG = Buffer.from("fake-image-bytes").toString("base64");
const noShrink = async (base64: string, mimeType: string) => ({ base64, mimeType });

function judgeFetch(answer: unknown, status = 200): { fetch: typeof fetch; calls: Array<{ url: string; body: string }> } {
  const calls: Array<{ url: string; body: string }> = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    const body = status === 200 ? { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40, totalTokenCount: 940 } } : { error: { code: status, message: "nope" } };
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("structure prompt (every path and style)", () => {
  test("every room × style × mode carries the structure rules first and the camera rule", () => {
    for (const room of ROOM_TYPES) {
      for (const style of STYLES) {
        for (const declutterOnly of [false, true]) {
          const p = buildStagingPrompt(room, style, { declutterOnly });
          expect(p.indexOf("THE BUILDING AND THE CAMERA DO NOT CHANGE")).toBeGreaterThan(0);
          expect(p.indexOf("THE BUILDING AND THE CAMERA DO NOT CHANGE")).toBeLessThan(p.indexOf(declutterOnly ? "REMOVE ONLY" : "ADD NEW STAGING"));
          expect(p).toContain("Do NOT straighten, rotate, zoom, re-center, re-crop");
          expect(p).toContain("sloped, angled or half walls");
          expect(p).toContain("Never add, remove, move or close a door");
          expect(p).toContain("keep it that way");
        }
      }
    }
  });
  test("declutter removes loose items only and keeps attached elements", () => {
    const p = buildStagingPrompt("bedroom", "modern", { declutterOnly: true });
    expect(p).toContain("REMOVE ONLY WHAT IS LOOSE");
    expect(p).toContain("Keep everything attached to the building");
    expect(p).not.toContain("ADD NEW STAGING");
  });
  test("feedback from a rejected attempt is appended once, verbatim-safe", () => {
    const p = buildStagingPrompt("living-room", "coastal", { feedback: "the door on the right wall was removed" });
    expect(p).toContain("A PREVIOUS ATTEMPT AT THIS EDIT WAS REJECTED");
    expect(p).toContain("the door on the right wall was removed");
    expect(buildStagingPrompt("living-room", "coastal", { feedback: "  " })).not.toContain("PREVIOUS ATTEMPT");
  });
});

describe("parseJudgeAnswer", () => {
  test("accepts the schema, strips fences, bounds the list", () => {
    const r = parseJudgeAnswer('```json\n{"structure_preserved":false,"camera_preserved":true,"changes":["a","b","c","d","e","f","g"],"confidence":0.9}\n```');
    expect(r).toEqual({ preserved: false, changes: ["a", "b", "c", "d", "e", "f"], confidence: 0.9 });
  });
  test("both flags must be true to pass; missing confidence is 0.5; junk is null", () => {
    expect(parseJudgeAnswer('{"structure_preserved":true,"camera_preserved":false,"changes":[]}')).toEqual({ preserved: false, changes: [], confidence: 0.5 });
    expect(parseJudgeAnswer('{"structure_preserved":true,"camera_preserved":true,"changes":[]}')!.preserved).toBe(true);
    expect(parseJudgeAnswer("not json")).toBeNull();
    expect(parseJudgeAnswer('{"structure_preserved":"yes"}')).toBeNull();
  });
  test("judge prompt names declutter vs staging and lists the structure classes", () => {
    expect(buildJudgePrompt(true)).toContain("remove loose furniture");
    expect(buildJudgePrompt(false)).toContain("replace the loose furniture");
    for (const k of ["walls", "windows", "doors and openings", "ceiling", "floor", "camera"]) expect(buildJudgePrompt(false)).toContain(k);
  });
});

describe("checkStructure (faked Google)", () => {
  const input = { before: { base64: IMG, mimeType: "image/jpeg" }, after: { base64: IMG, mimeType: "image/png" }, declutter: false };
  test("pass: sends both images with the key in the header only, records usage", async () => {
    const { fetch, calls } = judgeFetch({ structure_preserved: true, camera_preserved: true, changes: [], confidence: 0.95 });
    const r = await checkStructure(input, { fetch, apiKey: FAKE_KEY, model: "judge-x", shrink: noShrink });
    expect(r.verdict).toBe("pass");
    expect(r.usage).toEqual({ promptTokenCount: 900, candidatesTokenCount: 40, totalTokenCount: 940 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/judge-x:generateContent");
    expect(calls[0]!.url).not.toContain(FAKE_KEY);
    const body = JSON.parse(calls[0]!.body);
    expect(body.contents[0].parts.filter((p: { inlineData?: unknown }) => p.inlineData)).toHaveLength(2);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
  });
  test("fail with confidence: issues come back, bounded", async () => {
    const { fetch } = judgeFetch({ structure_preserved: false, camera_preserved: true, changes: ["the sloped ceiling on the left became a flat wall"], confidence: 0.9 });
    const r = await checkStructure(input, { fetch, apiKey: FAKE_KEY, shrink: noShrink });
    expect(r.verdict).toBe("fail");
    expect(r.issues).toEqual(["the sloped ceiling on the left became a flat wall"]);
  });
  test(`fail below ${FAIL_MIN_CONFIDENCE} confidence is unknown (no retry)`, async () => {
    const { fetch } = judgeFetch({ structure_preserved: false, camera_preserved: true, changes: ["maybe"], confidence: 0.3 });
    const r = await checkStructure(input, { fetch, apiKey: FAKE_KEY, shrink: noShrink });
    expect(r.verdict).toBe("unknown");
    expect(r.error).toBe("low_confidence");
  });
  test("http error, junk text, timeout, no key → unknown, never throws", async () => {
    expect((await checkStructure(input, { fetch: judgeFetch({}, 500).fetch, apiKey: FAKE_KEY, shrink: noShrink })).verdict).toBe("unknown");
    expect((await checkStructure(input, { fetch: judgeFetch("garbage").fetch, apiKey: FAKE_KEY, shrink: noShrink })).verdict).toBe("unknown");
    const hang = (async (_u: unknown, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as unknown as typeof fetch;
    const t = await checkStructure(input, { fetch: hang, apiKey: FAKE_KEY, timeoutMs: 20, shrink: noShrink });
    expect(t).toMatchObject({ verdict: "unknown", error: "timeout" });
    expect((await checkStructure(input, { fetch: judgeFetch({}).fetch, apiKey: "", shrink: noShrink })).error).toBe("not_configured");
  });
});

describe("generateWithStructureGuard", () => {
  const img = (tag: string): GeminiImageResult => ({ imageBase64: Buffer.from(tag).toString("base64"), mimeType: "image/png", model: "m", latencyMs: 1, sizeRequested: "1K", attempts: 1 });
  const base = { imageBase64: IMG, mimeType: "image/jpeg", size: "1K" as const, declutterOnly: false };
  const verdict = (v: "pass" | "fail" | "unknown", issues: string[] = []) => ({ verdict: v, issues, error: null, model: "j", latencyMs: 2 });

  test("pass: one generation, one check, first image kept", async () => {
    const prompts: string[] = [];
    const g = await generateWithStructureGuard(
      { ...base, deadlineAt: Date.now() + 120_000, buildPrompt: (f) => { prompts.push(f ?? ""); return `p:${f ?? ""}`; } },
      { generate: async () => img("one"), check: async () => verdict("pass"), enabled: true, retry: true },
    );
    expect(g.check).toMatchObject({ first: { verdict: "pass" }, retried: false, kept: 1, skipped: null });
    expect(g.attempts).toBe(1);
    expect(prompts).toEqual([""]);
    expect(Buffer.from(g.result.imageBase64, "base64").toString()).toBe("one");
  });

  test("fail: retries once with the issues in the prompt, judges again, returns the retry, sums attempts", async () => {
    const prompts: string[] = [];
    let n = 0;
    const g = await generateWithStructureGuard(
      { ...base, deadlineAt: Date.now() + 120_000, buildPrompt: (f) => { prompts.push(f ?? ""); return `p:${f ?? ""}`; } },
      {
        generate: async () => (++n === 1 ? { ...img("one"), attempts: 2 } : img("two")),
        check: async (i) => (Buffer.from(i.after.base64, "base64").toString() === "one" ? verdict("fail", ["door removed", "window moved"]) : verdict("pass")),
        enabled: true,
        retry: true,
      },
    );
    // Checker r1 LOW-1: the judge's words are mapped to fixed phrases before they reach the prompt.
    expect(prompts).toEqual(["", "a door or doorway was added, removed or moved; a window was added, removed, resized or moved"]);
    expect(g.check).toMatchObject({ first: { verdict: "fail" }, retried: true, second: { verdict: "pass" }, kept: 2 });
    expect(g.attempts).toBe(3);
    expect(Buffer.from(g.result.imageBase64, "base64").toString()).toBe("two");
  });

  test("fail but retry disabled, or unknown verdict: first image kept, no second generation", async () => {
    let n = 0;
    const gen = async () => { n++; return img("one"); };
    const a = await generateWithStructureGuard({ ...base, deadlineAt: Date.now() + 120_000, buildPrompt: () => "p" }, { generate: gen, check: async () => verdict("fail", ["x"]), enabled: true, retry: false });
    expect(a.check).toMatchObject({ first: { verdict: "fail" }, retried: false, kept: 1 });
    const b = await generateWithStructureGuard({ ...base, deadlineAt: Date.now() + 120_000, buildPrompt: () => "p" }, { generate: gen, check: async () => verdict("unknown"), enabled: true, retry: true });
    expect(b.check).toMatchObject({ first: { verdict: "unknown" }, retried: false, kept: 1 });
    expect(n).toBe(2);
  });

  test("disabled: no judge call at all", async () => {
    let judged = 0;
    const g = await generateWithStructureGuard({ ...base, deadlineAt: Date.now() + 120_000, buildPrompt: () => "p" }, { generate: async () => img("one"), check: async () => { judged++; return verdict("fail"); }, enabled: false, retry: true });
    expect(g.check).toMatchObject({ enabled: false, skipped: "disabled", first: null });
    expect(judged).toBe(0);
  });

  test("deadline: the check is skipped when little time is left, and a retry is skipped when the retry window is gone", async () => {
    let judged = 0;
    const tight = await generateWithStructureGuard(
      { ...base, deadlineAt: Date.now() + STRUCTURE_CHECK_MIN_REMAINING_MS - 1000, buildPrompt: () => "p" },
      { generate: async () => img("one"), check: async () => { judged++; return verdict("fail"); }, enabled: true, retry: true },
    );
    expect(tight.check.skipped).toBe("deadline");
    expect(judged).toBe(0);
    let gens = 0;
    const mid = await generateWithStructureGuard(
      { ...base, deadlineAt: Date.now() + STRUCTURE_RETRY_MIN_REMAINING_MS - 1000, buildPrompt: () => "p" },
      { generate: async () => { gens++; return img("one"); }, check: async () => verdict("fail", ["x"]), enabled: true, retry: true },
    );
    expect(mid.check).toMatchObject({ first: { verdict: "fail" }, retried: false, kept: 1 });
    expect(gens).toBe(1);
  });

  test("a retry that throws keeps the first image and still counts its attempts", async () => {
    let n = 0;
    const g = await generateWithStructureGuard(
      { ...base, deadlineAt: Date.now() + 120_000, buildPrompt: () => "p" },
      {
        generate: async () => { if (++n === 1) return img("one"); const e = new GeminiError("timeout", "slow"); e.attempts = 1; throw e; },
        check: async () => verdict("fail", ["x"]),
        enabled: true,
        retry: true,
      },
    );
    expect(g.check).toMatchObject({ retried: true, kept: 1, second: null });
    expect(g.attempts).toBe(2);
    expect(Buffer.from(g.result.imageBase64, "base64").toString()).toBe("one");
  });

  test("a first generation that throws propagates (route refunds as before)", async () => {
    await expect(
      generateWithStructureGuard({ ...base, deadlineAt: Date.now() + 120_000, buildPrompt: () => "p" }, { generate: async () => { throw new GeminiError("blocked", "no"); }, check: async () => verdict("pass"), enabled: true, retry: true }),
    ).rejects.toBeInstanceOf(GeminiError);
  });

  test("structureCheckRow is compact and bounded", () => {
    const row = structureCheckRow({ enabled: true, skipped: null, retried: true, kept: 2, first: { ...verdict("fail", ["a".repeat(500), "b", "c", "d", "e"]), usage: { promptTokenCount: 1, candidatesTokenCount: 2 } }, second: verdict("pass") });
    const first = row.first as { issues: string[]; usage: unknown };
    expect(first.issues).toHaveLength(4);
    expect(first.issues[0]!.length).toBe(120);
    expect(first.usage).toEqual({ prompt_tokens: 1, output_tokens: 2 });
    expect(JSON.stringify(row).length).toBeLessThan(1200);
  });
});
