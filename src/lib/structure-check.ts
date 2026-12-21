/**
 * Automatic structure check after staging (2026-12-17 feedback: the image
 * model rebuilt a sloped wall and moved a door; the user only found out after
 * the credit was spent).
 *
 * A vision model (GEMINI_JUDGE_MODEL when set, else JUDGE_MODEL_DEFAULT, with
 * the image model GEMINI_MODEL as fallback; same key, text output) sees the BEFORE and AFTER photos,
 * downscaled to JUDGE_EDGE px, and answers a fixed JSON schema: counts of
 * windows, doors/openings and ceiling fixtures in each image (a mismatch is
 * hard evidence), plus walls / built-ins / camera field of view. Loose
 * furniture and decor are explicitly ignored. In declutter mode the rule is the
 * same (only loose items may go).
 *
 * Cost (round 3, measured through the relay on gemini-3.1-flash-image): see
 * the round-3 result note; a check is well under a cent per image. The retry it can trigger costs one more image
 * generation (GEMINI_COST_USD_1K/2K), so STAGE_STRUCTURE_RETRY caps that at
 * one. Latency is a few seconds and is bounded by JUDGE_TIMEOUT_MS and the
 * request's overall deadline (callers skip the check when time is short).
 *
 * Fail open: any error, timeout or malformed answer is "unknown" and the caller
 * keeps the image it has. The judge never blocks a result on its own; only a
 * confident "fail" triggers the (single) retry.
 */
import { env } from "../env";
import { redact } from "./redact";
import { assertKeyNotInUrl, buildGeminiUrl, pickUsage, type GeminiUsage } from "./gemini";

export type StructureVerdict = "pass" | "fail" | "unknown";

export interface StructureCheckResult {
  verdict: StructureVerdict;
  /** Short, user-safe descriptions of what changed (empty on pass/unknown). */
  issues: string[];
  /** Why the verdict is `unknown` (error class), or null. */
  error: string | null;
  model: string;
  latencyMs: number;
  usage?: GeminiUsage;
  /** Error class of the first model when the answer came from the fallback model. */
  fallbackFrom?: string;
}

export interface StructureCheckInput {
  before: { base64: string; mimeType: string };
  after: { base64: string; mimeType: string };
  declutter: boolean;
}

export interface StructureCheckDeps {
  fetch?: typeof fetch;
  apiKey?: string;
  /** Single model (tests, overrides); same as `models: [model]`. */
  model?: string;
  /** Models to try in order; a 404 / model-not-found moves to the next. Default resolveJudgeModels(env). */
  models?: string[];
  timeoutMs?: number;
  /** Optional downscaler (sharp) so the judge sees small images; identity when absent. */
  shrink?: (b64: string, mime: string) => Promise<{ base64: string; mimeType: string }>;
}

/**
 * Long edge sent to the judge. Round 3: 1024 (was 768) so small ceiling
 * fixtures such as smoke detectors are visible; still a few Gemini tiles.
 */
export const JUDGE_EDGE = 1024;
/**
 * Round 4 (Checker r1 MED-1): the judge defaults to a current text model with
 * structured-output support (live per Google's deprecations page on 2026-12-20,
 * no shutdown announced). The image model is the fallback only: its model page
 * lists structured output as not supported.
 */
export const JUDGE_MODEL_DEFAULT = "gemini-3.5-flash-lite";

/** schema: responseSchema + JSON mime (text models). prompt: JSON asked for in the prompt (image models, and the 400 retry). */
export type JudgeMode = "schema" | "prompt";

/** Image-output models do not support structured output: send them the JSON-in-prompt body. */
export function isImageModel(model: string): boolean {
  return /image|banana/i.test(model);
}
export const JUDGE_TIMEOUT_MS_DEFAULT = 20_000;

const COUNT_FIELD = (what: string) => ({ type: "INTEGER", description: `number of ${what}` });

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    windows_before: COUNT_FIELD("windows visible (fully or partly) in the FIRST image"),
    windows_after: COUNT_FIELD("windows visible (fully or partly) in the SECOND image"),
    doors_before: COUNT_FIELD("doors, doorways, closet openings and pass-throughs in the FIRST image"),
    doors_after: COUNT_FIELD("doors, doorways, closet openings and pass-throughs in the SECOND image"),
    ceiling_fixtures_before: COUNT_FIELD("ceiling fixtures (recessed lights, light fixtures, fans, smoke detectors, vents, sprinklers) in the FIRST image"),
    ceiling_fixtures_after: COUNT_FIELD("ceiling fixtures (recessed lights, light fixtures, fans, smoke detectors, vents, sprinklers) in the SECOND image"),
    wall_faces_before: COUNT_FIELD("distinct wall faces in the FIRST image: each flat wall face, each sloped or angled surface (stair underside, sloped ceiling, knee wall) and each side of an alcove, niche or bump-out"),
    wall_faces_after: COUNT_FIELD("distinct wall faces in the SECOND image, counted the same way"),
    sloped_percent_before: { type: "INTEGER", description: "percent (0-100) of the FIRST image covered by sloped or angled wall/ceiling surfaces" },
    sloped_percent_after: { type: "INTEGER", description: "percent (0-100) of the SECOND image covered by sloped or angled wall/ceiling surfaces" },
    walls_preserved: { type: "BOOLEAN", description: "true only if every wall plane, slope, soffit, corner and the ceiling shape are the same" },
    built_ins_preserved: { type: "BOOLEAN", description: "true only if built-ins, cabinets, stairs, columns, fireplaces, trim and the floor layout are the same" },
    camera_preserved: { type: "BOOLEAN", description: "true only if the viewpoint, field of view, framing, crop, tilt and lens look the same" },
    structure_preserved: { type: "BOOLEAN", description: "true only if nothing in the building changed" },
    changes: { type: "ARRAY", items: { type: "STRING" }, description: "each structural or camera change, one short sentence, empty if none" },
    confidence: { type: "NUMBER", description: "0 to 1, how sure you are of your counts and answers" },
  },
  required: ["windows_before", "windows_after", "doors_before", "doors_after", "ceiling_fixtures_before", "ceiling_fixtures_after", "wall_faces_before", "wall_faces_after", "sloped_percent_before", "sloped_percent_after", "walls_preserved", "built_ins_preserved", "camera_preserved", "structure_preserved", "changes", "confidence"],
  propertyOrdering: ["windows_before", "windows_after", "doors_before", "doors_after", "ceiling_fixtures_before", "ceiling_fixtures_after", "wall_faces_before", "wall_faces_after", "sloped_percent_before", "sloped_percent_after", "walls_preserved", "built_ins_preserved", "camera_preserved", "structure_preserved", "changes", "confidence"],
} as const;

export function buildJudgePrompt(declutter: boolean): string {
  return `You are a strict quality inspector for real-estate virtual staging. The FIRST image is the original photo of a room. The SECOND image is an AI edit of it that was only allowed to ${declutter ? "remove loose furniture, decor and personal items" : "replace the loose furniture and decor"}. Image models often delete a window and hang wall art where it was, add a smoke detector or light to the ceiling, flatten a sloped wall, or re-shoot the room from a narrower, more centered camera. Your job is to catch exactly that.

Work through this checklist on BOTH images, separately, before you answer:
1. Count the windows in each image (fully or partly visible). A window with closed blinds, shades or curtains is still a window. If a window became wall art, a mirror, a panel or plain wall, the counts differ.
2. Count the doors and openings in each image: doors, doorways, closet doors, archways, pass-throughs.
3. Count the ceiling fixtures in each image: recessed lights, light fixtures, fans, smoke detectors, vents, sprinklers. Look at the whole ceiling, they are small.
4. Count the wall faces in each image: each flat wall face, each sloped or angled surface (stair underside, sloped ceiling, knee wall) and each side of an alcove, niche or bump-out. Then estimate what percent of each image is covered by sloped or angled surfaces. Trace the outline of every sloped surface: if it became a flat wall, got smaller, or moved, or if a new alcove, recess or bump-out appeared, the walls changed. Also check soffits, bulkheads, ceiling height and slope.
5. Permanent elements: built-ins, cabinets, counters, columns, stairs, railings, fireplaces, radiators, trim, floor material and plank direction?
6. Camera: same viewpoint and field of view? A wide-angle phone photo must stay wide-angle: the same walls, corners and amount of ceiling and floor are visible, and each corner, door frame and window sits at the same place in the frame. A narrower view, a more centered or symmetric composition, a different height, or straightened/rectified perspective beyond a slight rotation is a camera change.

IGNORE: furniture, rugs, lamps, wall art on bare wall, plants, bedding, boxes, clothing, clutter, and small differences in lighting, color grading, sharpness or noise.

Report the counts honestly even when they match. Set structure_preserved and camera_preserved to true only if the checklist found no difference. In changes, be specific and brief, e.g. "the window above the bed became framed art", "a smoke detector was added to the ceiling", "the sloped wall on the left became a flat wall".`;
}

const FIELD_LINES = Object.entries(RESPONSE_SCHEMA.properties)
  .map(([k, v]) => `- "${k}": ${v.type === "ARRAY" ? "array of strings" : v.type.toLowerCase()}, ${v.description}`)
  .join("\n");

/** Appended to the prompt in "prompt" mode, where no responseSchema is sent. */
export const JSON_INSTRUCTION = `Answer with ONLY one JSON object, no prose and no code fence, with exactly these keys:\n${FIELD_LINES}`;

/** One building-element count pair; a difference is a fixed, model-text-free issue string. */
const COUNT_PAIRS: Array<[string, string, string]> = [
  ["windows_before", "windows_after", "window count"],
  ["doors_before", "doors_after", "door or opening count"],
  ["ceiling_fixtures_before", "ceiling_fixtures_after", "ceiling fixture count"],
];

/**
 * Wall faces are counted noisily (a wardrobe or tall headboard can hide an
 * alcove side, declutter can reveal one). Round 4 (Checker r1 MED-3): a
 * difference of 1 counts only when the judge also says the walls changed
 * (walls_preserved=false or a change sentence about a wall); 2 or more is hard.
 */
export const WALL_FACES_HARD_DELTA = 2;
const WALL_CHANGE_TEXT = /\b(walls?|slope[sd]?|sloping|alcoves?|niches?|recess(es)?|bump-?outs?|soffits?|bulkheads?|knee wall|chimney breast)\b/i;
const mentionsWallChange = (changes: string[]) => changes.some((c) => WALL_CHANGE_TEXT.test(c.replace(/\bwall[- ](art|decor|hanging|mirror|shel(f|ves)|clock|lamp|sconce)s?\b/gi, "")));

/**
 * A sloped/angled area that shrank or grew this much is a wall change (12-17:
 * the under-stair slope became a small triangle above a flat wall). Absolute
 * and relative floors keep estimate noise on unchanged rooms from failing.
 */
export const SLOPED_MIN_ABS_DELTA = 8;
export const SLOPED_MIN_REL_DELTA = 0.4;
/**
 * Round 4 (Checker r1 LOW-3): from a before near 0% the relative rule is
 * trivially met, so a flat room mis-estimated at 8-14% would fail. Below
 * SLOPED_NEAR_ZERO the change must be at least SLOPED_NEAR_ZERO_ABS_DELTA points.
 */
export const SLOPED_NEAR_ZERO = 5;
export const SLOPED_NEAR_ZERO_ABS_DELTA = 15;

export interface ParsedJudgeAnswer {
  preserved: boolean;
  changes: string[];
  confidence: number;
}

/**
 * Parse the judge's JSON; null when it is not usable. Exported for tests.
 * Count mismatches are treated as hard evidence: they make the pair "not
 * preserved" even when the model's own booleans say otherwise.
 */
export function parseJudgeAnswer(text: string): ParsedJudgeAnswer | null {
  let raw: unknown;
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    raw = JSON.parse(cleaned);
  } catch {
    // Prompt mode (no responseSchema): the model may wrap the object in prose.
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      raw = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.structure_preserved !== "boolean" || typeof o.camera_preserved !== "boolean") return null;
  const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 100;
  const isPercent = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
  const countIssues: string[] = [];
  for (const [b, a, label] of COUNT_PAIRS) {
    if (isCount(o[b]) && isCount(o[a]) && o[b] !== o[a]) countIssues.push(`${label} changed from ${o[b]} to ${o[a]}`);
  }
  const modelChanges = Array.isArray(o.changes) ? o.changes.filter((c): c is string => typeof c === "string").map((c) => redact(c).slice(0, 160)) : [];
  const wb = o.wall_faces_before;
  const wa = o.wall_faces_after;
  if (isCount(wb) && isCount(wa) && wb !== wa) {
    const hard = Math.abs(wa - wb) >= WALL_FACES_HARD_DELTA;
    if (hard || o.walls_preserved === false || mentionsWallChange(modelChanges)) countIssues.push(`wall face count changed from ${wb} to ${wa}`);
  }
  const sb = o.sloped_percent_before;
  const sa = o.sloped_percent_after;
  if (isPercent(sb) && isPercent(sa)) {
    const d = Math.abs(sa - sb);
    const nearZeroOk = sb >= SLOPED_NEAR_ZERO || d >= SLOPED_NEAR_ZERO_ABS_DELTA;
    if (d >= SLOPED_MIN_ABS_DELTA && d >= SLOPED_MIN_REL_DELTA * Math.max(sa, sb) && nearZeroOk) countIssues.push(`sloped wall area changed from about ${sb}% to ${sa}% of the photo`);
  }
  const changes = [...countIssues, ...modelChanges].slice(0, 6);
  const confidence = typeof o.confidence === "number" && Number.isFinite(o.confidence) ? Math.max(0, Math.min(1, o.confidence)) : 0.5;
  const preserved = o.structure_preserved && o.camera_preserved && o.walls_preserved !== false && o.built_ins_preserved !== false && countIssues.length === 0;
  return { preserved, changes, confidence };
}

/**
 * Models to try, in order. Round 3: the 12-17 default (gemini-2.5-flash) is
 * listed by Google as shut down on 2026-12-01 and every production check read
 * "unknown" (the error class was not logged, so http_404 is the likely, not
 * proven, cause).
 * Round 4 (Checker r1 MED-1): the judge defaults to JUDGE_MODEL_DEFAULT, a
 * current text model with structured output; the image model (GEMINI_MODEL),
 * which the key is guaranteed to serve, is the fallback on a 404 /
 * model-not-found 400 or a 400 that survives the prompt-mode retry.
 * GEMINI_JUDGE_MODEL overrides the default; set it to GEMINI_MODEL to use only
 * the image model.
 */
export function resolveJudgeModels(e: { GEMINI_JUDGE_MODEL?: string; GEMINI_MODEL: string }): string[] {
  const primary = e.GEMINI_JUDGE_MODEL?.trim() || JUDGE_MODEL_DEFAULT;
  return primary === e.GEMINI_MODEL ? [primary] : [primary, e.GEMINI_MODEL];
}


/** A fail needs the judge to be at least this sure, else the verdict is "unknown" (no retry). */
export const FAIL_MIN_CONFIDENCE = 0.6;

/**
 * The exact generateContent body the judge sends. Exported for the dev relay harness.
 * "schema": responseSchema + JSON mime type (text models). "prompt": no schema, the
 * JSON shape is spelled out in the prompt and parseJudgeAnswer extracts it (image
 * models, whose model pages list structured output as not supported, and the
 * one-time retry after an http_400).
 */
export function buildJudgeBody(declutter: boolean, before: { base64: string; mimeType: string }, after: { base64: string; mimeType: string }, mode: JudgeMode = "schema"): string {
  const prompt = mode === "prompt" ? `${buildJudgePrompt(declutter)}\n\n${JSON_INSTRUCTION}` : buildJudgePrompt(declutter);
  const generationConfig =
    mode === "prompt"
      ? { responseModalities: ["TEXT"], temperature: 0 }
      : { responseModalities: ["TEXT"], responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA, temperature: 0 };
  return JSON.stringify({
    contents: [
      {
        parts: [
          { text: prompt },
          { text: "FIRST image (original):" },
          { inlineData: { mimeType: before.mimeType, data: before.base64 } },
          { text: "SECOND image (edit):" },
          { inlineData: { mimeType: after.mimeType, data: after.base64 } },
        ],
      },
    ],
    // TEXT only: required when the judge runs on the image model, harmless on text models.
    generationConfig,
  });
}

type JudgeResponse = {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: unknown;
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
};

/** A model that does not exist / was retired: try the next one. */
function isModelMissing(status: number, data: JudgeResponse | null): boolean {
  if (status === 404) return true;
  return status === 400 && /not found|is not supported|unsupported model|no longer available/i.test(data?.error?.message ?? "");
}

export async function checkStructure(input: StructureCheckInput, deps: StructureCheckDeps = {}): Promise<StructureCheckResult> {
  const started = Date.now();
  const models = deps.models?.length ? deps.models : deps.model ? [deps.model] : resolveJudgeModels(env);
  let model = models[0] ?? "";
  let fallbackFrom: string | undefined;
  const unknown = (error: string): StructureCheckResult => ({ verdict: "unknown", issues: [], error, model, latencyMs: Date.now() - started, ...(fallbackFrom ? { fallbackFrom } : {}) });
  const apiKey = deps.apiKey ?? env.GEMINI_API_KEY;
  if (!apiKey || !model) return unknown("not_configured");
  const shrink = deps.shrink ?? defaultShrink;
  let before = input.before;
  let after = input.after;
  try {
    [before, after] = await Promise.all([shrink(input.before.base64, input.before.mimeType), shrink(input.after.base64, input.after.mimeType)]);
  } catch {
    /* send full size */
  }
  const bodyFor = (mode: JudgeMode) => buildJudgeBody(input.declutter, before, after, mode);
  // One timeout for the whole check, fallback included (it never extends the request deadline).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? JUDGE_TIMEOUT_MS_DEFAULT);
  try {
    // At most one prompt-mode retry per check (Checker r1 MED-1), so calls <= models.length + 1.
    let promptRetryUsed = false;
    let mode: JudgeMode = "schema";
    let sameModelRetry = false;
    for (let i = 0; i < models.length; i++) {
      if (!sameModelRetry) mode = isImageModel(models[i]!) ? "prompt" : "schema";
      sameModelRetry = false;
      model = models[i]!;
      const url = buildGeminiUrl(model);
      try {
        assertKeyNotInUrl(url, apiKey);
      } catch {
        return unknown("not_configured");
      }
      const res = await (deps.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: bodyFor(mode),
        signal: controller.signal,
      });
      let data: JudgeResponse | null = null;
      try {
        data = (await res.json()) as JudgeResponse;
      } catch {
        /* classified below */
      }
      if (!res.ok || !data || data.error) {
        const cls = data ? `http_${res.status}` : `non_json_${res.status}`;
        if (i + 1 < models.length && isModelMissing(res.status, data)) {
          fallbackFrom = cls;
          continue;
        }
        if (res.status === 400 && !isModelMissing(res.status, data)) {
          // The request shape was rejected (e.g. responseSchema on a model without
          // structured output): retry once on the same model in prompt mode.
          if (mode === "schema" && !promptRetryUsed) {
            promptRetryUsed = true;
            fallbackFrom = cls;
            mode = "prompt";
            sameModelRetry = true;
            i--;
            continue;
          }
          if (i + 1 < models.length) {
            fallbackFrom = cls;
            continue;
          }
        }
        return unknown(cls);
      }
      const usage = pickUsage(data.usageMetadata);
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text.trim()) {
        const reason = data.promptFeedback?.blockReason ?? data.candidates?.[0]?.finishReason ?? "EMPTY";
        return { ...unknown(`no_text_${String(reason).replace(/[^A-Z_]/gi, "").slice(0, 24)}`), usage };
      }
      const parsed = parseJudgeAnswer(text);
      if (!parsed) return { ...unknown("unparseable"), usage };
      const base = { model, latencyMs: Date.now() - started, usage, ...(fallbackFrom ? { fallbackFrom } : {}) };
      if (parsed.preserved) return { verdict: "pass", issues: [], error: null, ...base };
      if (parsed.confidence < FAIL_MIN_CONFIDENCE) return { verdict: "unknown", issues: parsed.changes, error: "low_confidence", ...base };
      return { verdict: "fail", issues: parsed.changes, error: null, ...base };
    }
    return unknown("not_configured");
  } catch (e) {
    const aborted = controller.signal.aborted || (e instanceof Error && e.name === "AbortError");
    return unknown(aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
}

/** Downscale with sharp when available; returns the input untouched otherwise. */
export async function defaultShrink(base64: string, mimeType: string): Promise<{ base64: string; mimeType: string }> {
  try {
    const sharp = (await import("sharp")).default;
    const out = await sharp(Buffer.from(base64, "base64"), { failOn: "error", limitInputPixels: 30_000_000 })
      .rotate()
      .resize({ width: JUDGE_EDGE, height: JUDGE_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return { base64: out.toString("base64"), mimeType: "image/jpeg" };
  } catch {
    return { base64, mimeType };
  }
}
