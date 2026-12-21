/**
 * 2026-12-20 production failure (round 3): the live judge returned "unknown"
 * with the reason hidden, and the bedroom window above the bed became framed
 * art plus a new smoke detector. These tests pin: the error class in the log
 * line and response, the counting judge (windows / doors / ceiling fixtures,
 * wall planes, field of view), the judge model fallback, and the prompt rules.
 * All network is faked.
 */
import { describe, expect, test } from "bun:test";
import { buildJudgePrompt, checkStructure, parseJudgeAnswer, resolveJudgeModels, type StructureCheckResult } from "./lib/structure-check";
import { buildStagingPrompt, ROOM_TYPES, STYLES } from "./lib/gemini";
import { retryFeedbackFromIssues, structureCheckResponse, structureLogField, type GuardedGeneration } from "./routes/stage";

const FAKE_KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAK";
const IMG = Buffer.from("fake-image-bytes").toString("base64");
const noShrink = async (base64: string, mimeType: string) => ({ base64, mimeType });
const input = { before: { base64: IMG, mimeType: "image/jpeg" }, after: { base64: IMG, mimeType: "image/png" }, declutter: false };

const GOOD = {
  windows_before: 1, windows_after: 1, doors_before: 1, doors_after: 1, ceiling_fixtures_before: 2, ceiling_fixtures_after: 2,
  walls_preserved: true, built_ins_preserved: true, camera_preserved: true, structure_preserved: true, changes: [], confidence: 0.9,
};

const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (answer: unknown) => res(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40 } });

describe("parseJudgeAnswer: counts are hard evidence", () => {
  test("window removed: counts differ → not preserved even if the model says preserved", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, windows_after: 0 }))!;
    expect(r.preserved).toBe(false);
    expect(r.changes[0]).toBe("window count changed from 1 to 0");
  });
  test("ceiling fixture added and door count changed are both reported", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, ceiling_fixtures_after: 3, doors_after: 0, changes: ["framed art replaced the window"] }))!;
    expect(r.preserved).toBe(false);
    expect(r.changes).toEqual(["door or opening count changed from 1 to 0", "ceiling fixture count changed from 2 to 3", "framed art replaced the window"]);
  });
  test("wall planes or built-ins changed → not preserved", () => {
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, walls_preserved: false }))!.preserved).toBe(false);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, built_ins_preserved: false }))!.preserved).toBe(false);
  });
  test("12-17 failure: sloped area shrank (25% → 6%) or a recess added (wall faces 4 → 6) → not preserved", () => {
    const shrank = parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 25, sloped_percent_after: 6 }))!;
    expect(shrank.preserved).toBe(false);
    expect(shrank.changes[0]).toBe("sloped wall area changed from about 25% to 6% of the photo");
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 4, wall_faces_after: 6 }))!.changes[0]).toBe("wall face count changed from 4 to 6");
    expect(retryFeedbackFromIssues([shrank.changes[0]!])).toBe("a wall was added, removed or moved");
  });
  test("sloped estimate noise (20% vs 25%, 3% vs 0%) is not a change", () => {
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 25, sloped_percent_after: 20 }))!.preserved).toBe(true);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 3, sloped_percent_after: 0 }))!.preserved).toBe(true);
  });
  test("all equal → preserved; non-integer counts are ignored, not fatal", () => {
    expect(parseJudgeAnswer(JSON.stringify(GOOD))!.preserved).toBe(true);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, windows_after: "one" }))!.preserved).toBe(true);
  });
});

describe("judge prompt: explicit checklist", () => {
  test("asks to count windows, doors/openings and ceiling fixtures incl. smoke detectors, and to compare field of view", () => {
    const p = buildJudgePrompt(false);
    for (const k of ["Count the windows", "Count the doors", "smoke detectors", "field of view", "wide-angle", "wall art"]) expect(p).toContain(k);
  });
});

describe("judge model + error classes", () => {
  test("default judge model is the text default with the image model as fallback (round 4); a set one falls back to the image model", () => {
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: undefined, GEMINI_MODEL: "img-model" })).toEqual(["gemini-3.5-flash-lite", "img-model"]);
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: "judge-x", GEMINI_MODEL: "img-model" })).toEqual(["judge-x", "img-model"]);
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: "img-model", GEMINI_MODEL: "img-model" })).toEqual(["img-model"]);
  });
  test("404 on the first model → retried once on the fallback, records why", async () => {
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(String(url));
      return urls.length === 1 ? res(404, { error: { code: 404, message: "models/judge-x is not found" } }) : ok(GOOD);
    }) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["judge-x", "img-model"], shrink: noShrink });
    expect(urls.map((u) => u.split("/models/")[1])).toEqual(["judge-x:generateContent", "img-model:generateContent"]);
    expect(r).toMatchObject({ verdict: "pass", model: "img-model", fallbackFrom: "http_404" });
  });
  test("a 500 is not retried on another model; error is http_500", async () => {
    let n = 0;
    const f = (async () => (n++, res(500, { error: { code: 500 } }))) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["judge-x", "img-model"], shrink: noShrink });
    expect(n).toBe(1);
    expect(r).toMatchObject({ verdict: "unknown", error: "http_500" });
  });
  test("asks for TEXT only (works on image models) and JSON", async () => {
    let body: any;
    const f = (async (_u: string, init?: RequestInit) => ((body = JSON.parse(String(init?.body))), ok(GOOD))) as unknown as typeof fetch;
    await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["m"], shrink: noShrink });
    expect(body.generationConfig.responseModalities).toEqual(["TEXT"]);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
  });
  test("empty answer is classed by finish reason", async () => {
    const f = (async () => res(200, { candidates: [{ finishReason: "SAFETY" }] })) as unknown as typeof fetch;
    expect((await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["m"], shrink: noShrink })).error).toBe("no_text_SAFETY");
  });
});

describe("error surfaced in log line and response (no user data)", () => {
  const unk = (error: string): StructureCheckResult => ({ verdict: "unknown", issues: ["the window above the bed was removed"], error, model: "m", latencyMs: 5 });
  const chk = (first: StructureCheckResult | null, extra: Partial<GuardedGeneration["check"]> = {}): GuardedGeneration["check"] => ({ enabled: true, first, retried: false, second: null, kept: 1, skipped: null, ...extra });
  test("log field carries the error class", () => {
    expect(structureLogField(chk(unk("http_404")))).toBe("unknown(http_404)");
    expect(structureLogField(chk({ ...unk("low_confidence") }, { retried: true, second: { ...unk("timeout") }, kept: 2 }))).toBe("unknown(low_confidence)>retry:unknown(timeout)");
    expect(structureLogField(chk({ verdict: "pass", issues: [], error: null, model: "m", latencyMs: 1 }))).toBe("pass");
    expect(structureLogField(chk(null, { skipped: "deadline" }))).toBe("deadline");
    expect(structureLogField(undefined)).toBe("-");
  });
  test("response object carries error but never the issue text", () => {
    const r = structureCheckResponse(chk(unk("http_404")));
    expect(r).toEqual({ verdict: "unknown", retried: false, kept: 1, error: "http_404" });
    expect(JSON.stringify(r)).not.toContain("window");
    expect(structureCheckResponse(chk(null, { skipped: "disabled" }))).toEqual({ verdict: null, retried: false, kept: 1, error: null });
  });
});

describe("retry feedback + staging prompt", () => {
  test("ceiling fixture count maps to fittings, not ceiling shape", () => {
    expect(retryFeedbackFromIssues(["ceiling fixture count changed from 2 to 3"])).toBe("fixed fittings such as lights, vents, smoke detectors or outlets were added or removed");
    expect(retryFeedbackFromIssues(["window count changed from 1 to 0"])).toBe("a window was added, removed, resized or moved");
  });
  test("every prompt forbids covering windows with art, adding/removing ceiling fixtures, and keeps the wide-angle view", () => {
    for (const room of ROOM_TYPES) for (const style of STYLES) for (const declutterOnly of [false, true]) {
      const p = buildStagingPrompt(room, style, { declutterOnly });
      expect(p).toContain("A window with closed blinds is still a window");
      expect(p).toContain("never cover, replace or fill a window");
      expect(p).toContain("Do not add a ceiling fixture");
      expect(p).toContain("wide-angle");
    }
  });
  test("bedroom no longer asks for art above the bed unconditionally", () => {
    const p = buildStagingPrompt("bedroom", "modern");
    expect(p).not.toContain("tasteful wall art above the bed");
    expect(p).toContain("If a window is on the wall behind the bed");
  });
});

describe("floor stays clear (Dillon 12-20: stacked books on the floor)", () => {
  test("every staging prompt says no loose clutter on the floor (round 4 wording, staging only)", () => {
    for (const room of ROOM_TYPES) for (const style of STYLES) {
      const p = buildStagingPrompt(room, style, { declutterOnly: false });
      expect(p).toContain("no stacks of books, boxes or loose clutter on the floor");
    }
  });
});
