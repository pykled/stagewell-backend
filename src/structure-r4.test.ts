/**
 * Round 4 (Checker r1 on fix/staging-structure-r3): judge request robustness
 * (MED-1), no ceiling fittings in the furniture lists (MED-2), wall-face count
 * of 1 is a soft signal (MED-3), thinking tokens are costed (LOW-1), the floor
 * line is staging-only (LOW-2), and the sloped-area rule ignores noise near 0%
 * (LOW-3). All network is faked.
 */
import { describe, expect, test } from "bun:test";
import { buildJudgeBody, checkStructure, JUDGE_MODEL_DEFAULT, parseJudgeAnswer, resolveJudgeModels } from "./lib/structure-check";
import { buildStagingPrompt, FURNITURE_BY_ROOM, pickUsage, ROOM_TYPES, STYLES } from "./lib/gemini";
import { costCentsFromUsage, successRow } from "./routes/stage";

const FAKE_KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAK";
const IMG = Buffer.from("fake-image-bytes").toString("base64");
const noShrink = async (base64: string, mimeType: string) => ({ base64, mimeType });
const input = { before: { base64: IMG, mimeType: "image/jpeg" }, after: { base64: IMG, mimeType: "image/png" }, declutter: false };
const img = { base64: IMG, mimeType: "image/jpeg" };

const GOOD = {
  windows_before: 1, windows_after: 1, doors_before: 1, doors_after: 1, ceiling_fixtures_before: 2, ceiling_fixtures_after: 2,
  wall_faces_before: 3, wall_faces_after: 3, sloped_percent_before: 0, sloped_percent_after: 0,
  walls_preserved: true, built_ins_preserved: true, camera_preserved: true, structure_preserved: true, changes: [], confidence: 0.9,
};
const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const okText = (text: string) => res(200, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40, thoughtsTokenCount: 800 } });

describe("MED-1: judge model and request modes", () => {
  test("default judge is a current text model, the image model is the fallback", () => {
    expect(JUDGE_MODEL_DEFAULT).toBe("gemini-3.5-flash-lite");
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: undefined, GEMINI_MODEL: "img" })).toEqual(["gemini-3.5-flash-lite", "img"]);
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: "  ", GEMINI_MODEL: "img" })).toEqual(["gemini-3.5-flash-lite", "img"]);
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: "judge-x", GEMINI_MODEL: "img" })).toEqual(["judge-x", "img"]);
    expect(resolveJudgeModels({ GEMINI_JUDGE_MODEL: "img", GEMINI_MODEL: "img" })).toEqual(["img"]);
  });

  test("schema mode sends responseSchema; prompt mode sends none and asks for JSON in the prompt", () => {
    const schema = JSON.parse(buildJudgeBody(false, img, img, "schema"));
    expect(schema.generationConfig.responseSchema).toBeDefined();
    expect(schema.generationConfig.responseMimeType).toBe("application/json");
    const prompt = JSON.parse(buildJudgeBody(false, img, img, "prompt"));
    expect(prompt.generationConfig.responseSchema).toBeUndefined();
    expect(prompt.generationConfig.responseMimeType).toBeUndefined();
    expect(prompt.generationConfig.responseModalities).toEqual(["TEXT"]);
    const text = prompt.contents[0].parts[0].text as string;
    expect(text).toContain("Answer with ONLY one JSON object");
    for (const k of ["windows_before", "wall_faces_after", "sloped_percent_before", "structure_preserved", "confidence"]) expect(text).toContain(k);
  });

  test("an image model is called in prompt mode directly (structured output is not supported there)", async () => {
    const bodies: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return okText(JSON.stringify(GOOD));
    }) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["gemini-3.1-flash-image"], shrink: noShrink });
    expect(r.verdict).toBe("pass");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].generationConfig.responseSchema).toBeUndefined();
  });

  test("http_400 in schema mode → one retry on the same model in prompt mode, which passes", async () => {
    const calls: Array<{ model: string; schema: boolean }> = [];
    const f = (async (u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      calls.push({ model: String(u).split("/models/")[1]!.split(":")[0]!, schema: !!b.generationConfig.responseSchema });
      return calls.length === 1 ? res(400, { error: { code: 400, message: "JSON mode is not enabled for this model" } }) : okText("```json\n" + JSON.stringify(GOOD) + "\n```");
    }) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["judge-x", "img-image"], shrink: noShrink });
    expect(calls).toEqual([{ model: "judge-x", schema: true }, { model: "judge-x", schema: false }]);
    expect(r).toMatchObject({ verdict: "pass", model: "judge-x", fallbackFrom: "http_400" });
  });

  test("400 retry also fails → falls back to the image model; bounded, never more than 3 calls", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return n <= 2 ? res(400, { error: { code: 400, message: "Invalid argument" } }) : okText(JSON.stringify(GOOD));
    }) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["judge-x", "img-image"], shrink: noShrink });
    expect(n).toBe(3);
    expect(r).toMatchObject({ verdict: "pass", model: "img-image" });
    let m = 0;
    const bad = (async () => {
      m++;
      return res(400, { error: { code: 400, message: "Invalid argument" } });
    }) as unknown as typeof fetch;
    const r2 = await checkStructure(input, { fetch: bad, apiKey: FAKE_KEY, models: ["judge-x", "img-image"], shrink: noShrink });
    expect(m).toBe(3);
    expect(r2).toMatchObject({ verdict: "unknown", error: "http_400" });
  });

  test("a 500 is not retried in prompt mode", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return res(500, { error: { code: 500, message: "internal" } });
    }) as unknown as typeof fetch;
    const r = await checkStructure(input, { fetch: f, apiKey: FAKE_KEY, models: ["judge-x"], shrink: noShrink });
    expect(n).toBe(1);
    expect(r.error).toBe("http_500");
  });

  test("prompt-mode answers with prose around the JSON still parse", () => {
    const r = parseJudgeAnswer("Here is my answer:\n" + JSON.stringify(GOOD) + "\nDone.");
    expect(r?.preserved).toBe(true);
    expect(parseJudgeAnswer("no json here")).toBeNull();
  });
});

describe("MED-2: furniture lists never ask for a ceiling fitting", () => {
  test("no FURNITURE_BY_ROOM entry names a ceiling fitting; table lamps stay", () => {
    for (const room of ROOM_TYPES) {
      expect(FURNITURE_BY_ROOM[room]).not.toMatch(/pendant|chandelier|ceiling|fan\b|sconce|recessed|track light/i);
    }
    expect(FURNITURE_BY_ROOM.bedroom).toContain("table lamps");
  });
});

describe("MED-3: wall-face difference of 1 is soft", () => {
  test("3 → 4 with a wardrobe added, walls preserved, no wall text → preserved", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 3, wall_faces_after: 4, changes: [] }))!;
    expect(r.preserved).toBe(true);
    const art = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 3, wall_faces_after: 4, structure_preserved: true, changes: [] }))!;
    expect(art.preserved).toBe(true);
  });
  test("difference of 1 that agrees with walls_preserved=false → reported", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 3, wall_faces_after: 4, walls_preserved: false }))!;
    expect(r.preserved).toBe(false);
    expect(r.changes[0]).toBe("wall face count changed from 3 to 4");
  });
  test("real 'sloped wall rebuilt' case (4 → 5, model text names the wall) still fails", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 4, wall_faces_after: 5, sloped_percent_before: 20, sloped_percent_after: 18, changes: ["the sloped wall under the stairs was rebuilt as a flat wall"] }))!;
    expect(r.preserved).toBe(false);
    expect(r.changes[0]).toBe("wall face count changed from 4 to 5");
  });
  test("wall art text alone does not count as a wall change", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 3, wall_faces_after: 4, changes: ["new wall art was hung"] }))!;
    expect(r.changes).not.toContain("wall face count changed from 3 to 4");
  });
  test("difference >= 2 stays hard", () => {
    const r = parseJudgeAnswer(JSON.stringify({ ...GOOD, wall_faces_before: 3, wall_faces_after: 5 }))!;
    expect(r.preserved).toBe(false);
    expect(r.changes[0]).toBe("wall face count changed from 3 to 5");
  });
});

describe("LOW-1: thinking tokens are costed", () => {
  test("pickUsage keeps thoughtsTokenCount", () => {
    expect(pickUsage({ promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 800 })).toEqual({ promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 800 });
  });
  test("thoughts are billed at the output rate", () => {
    // 1M thoughts at $3/M = 300 cents
    expect(costCentsFromUsage({ promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 1_000_000 }, "1K", { inputUsdPerM: 0, outputUsdPerM: 3 })).toBe(300);
    const row = successRow({ latencyMs: 1, size: "1K", options: {}, attempts: 1, storageError: null, imageUsages: [{ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }], judgeUsages: [{ promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 1_000_000 }], prices: { inputUsdPerM: 0, outputUsdPerM: 0 }, judgePrices: { inputUsdPerM: 0, outputUsdPerM: 3 } });
    expect(row.cost_cents).toBeGreaterThanOrEqual(300);
  });
});

describe("LOW-2: floor line is staging-only", () => {
  test("staging prompts carry the new wording; declutter does not; no 'only the rug' line anywhere", () => {
    for (const room of ROOM_TYPES) for (const style of STYLES) {
      const p = buildStagingPrompt(room, style);
      expect(p).toContain("no stacks of books, boxes or loose clutter on the floor");
      expect(p).not.toContain("the floor shows only the rug and the furniture");
      const d = buildStagingPrompt(room, style, { declutterOnly: true });
      expect(d).not.toContain("no stacks of books, boxes or loose clutter on the floor");
      expect(d).not.toContain("the floor shows only the rug");
    }
  });
});

describe("LOW-3: sloped-area rule near 0%", () => {
  test("0% → 8-14% is noise; 0% → 15% is a change; 25% → 6% still fails", () => {
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 0, sloped_percent_after: 10 }))!.preserved).toBe(true);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 3, sloped_percent_after: 14 }))!.preserved).toBe(true);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 0, sloped_percent_after: 15 }))!.preserved).toBe(false);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 25, sloped_percent_after: 6 }))!.preserved).toBe(false);
    expect(parseJudgeAnswer(JSON.stringify({ ...GOOD, sloped_percent_before: 5, sloped_percent_after: 13 }))!.preserved).toBe(false);
  });
});
