/**
 * Automatic structure check after staging (2026-12-17 feedback: the image
 * model rebuilt a sloped wall and moved a door; the user only found out after
 * the credit was spent).
 *
 * A cheap vision model (GEMINI_JUDGE_MODEL, default gemini-2.5-flash, same key)
 * sees the BEFORE and AFTER photos, downscaled to JUDGE_EDGE px, and answers a
 * fixed JSON schema: did any wall / window / door / opening / ceiling / beam /
 * built-in / column / stair / flooring layout / camera framing change? Loose
 * furniture and decor are explicitly ignored. In declutter mode the rule is the
 * same (only loose items may go).
 *
 * Cost: two ~768 px images are 258-516 tokens each on Gemini's tiling, plus a
 * ~350-token rubric; at the Flash list price ($0.30/M in, $2.50/M out) a check
 * is about $0.001 per image. The retry it can trigger costs one more image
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
}

export interface StructureCheckInput {
  before: { base64: string; mimeType: string };
  after: { base64: string; mimeType: string };
  declutter: boolean;
}

export interface StructureCheckDeps {
  fetch?: typeof fetch;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  /** Optional downscaler (sharp) so the judge sees small images; identity when absent. */
  shrink?: (b64: string, mime: string) => Promise<{ base64: string; mimeType: string }>;
}

/** Long edge sent to the judge; 768 keeps each image to 1-2 Gemini tiles. */
export const JUDGE_EDGE = 768;
export const JUDGE_TIMEOUT_MS_DEFAULT = 20_000;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    structure_preserved: { type: "BOOLEAN", description: "true only if every wall, window, door, opening, ceiling, beam, built-in, column, stair and the flooring layout are unchanged" },
    camera_preserved: { type: "BOOLEAN", description: "true only if the viewpoint, framing, crop, tilt and lens look the same" },
    changes: { type: "ARRAY", items: { type: "STRING" }, description: "each structural or camera change, one short sentence, empty if none" },
    confidence: { type: "NUMBER", description: "0 to 1, how sure you are of the verdict" },
  },
  required: ["structure_preserved", "camera_preserved", "changes", "confidence"],
} as const;

export function buildJudgePrompt(declutter: boolean): string {
  return `You are a strict quality inspector for real-estate virtual staging. The FIRST image is the original photo of a room. The SECOND image is an AI edit of it that was only allowed to ${declutter ? "remove loose furniture, decor and personal items" : "replace the loose furniture and decor"}.

Decide whether the edit changed the BUILDING or the CAMERA. Compare carefully:
- walls: count, position, angle, length, height, sloped or angled walls, soffits, bulkheads, stair undersides, alcoves, niches
- windows: count, size, position, frames, blinds or coverings
- doors and openings: count, position, size, swing, doorways, closets, archways
- ceiling: height, slope, beams, vaults, recessed lights, fans, vents
- floor: material, color, plank or tile direction, level changes, steps
- permanent elements: built-ins, cabinets, counters, columns, stairs, railings, fireplaces, radiators, outlets, switches, trim
- camera: viewpoint, framing, crop, zoom, tilt, horizon, lens distortion

IGNORE: furniture, rugs, lamps, art, plants, curtains that hang loose, bedding, boxes, clothing, clutter, and small differences in lighting, color grading, sharpness or noise.

Report only changes you can actually see when comparing the two images. If the building and the camera are the same and only the loose contents differ, structure_preserved and camera_preserved are both true and changes is empty. Be specific and brief in each change, e.g. "the sloped ceiling on the left became a flat wall" or "the door on the right wall was removed".`;
}

/** Parse the judge's JSON; null when it is not usable. Exported for tests. */
export function parseJudgeAnswer(text: string): { preserved: boolean; changes: string[]; confidence: number } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.structure_preserved !== "boolean" || typeof o.camera_preserved !== "boolean") return null;
  const changes = Array.isArray(o.changes) ? o.changes.filter((c): c is string => typeof c === "string").map((c) => redact(c).slice(0, 160)).slice(0, 6) : [];
  const confidence = typeof o.confidence === "number" && Number.isFinite(o.confidence) ? Math.max(0, Math.min(1, o.confidence)) : 0.5;
  return { preserved: o.structure_preserved && o.camera_preserved, changes, confidence };
}

/** A fail needs the judge to be at least this sure, else the verdict is "unknown" (no retry). */
export const FAIL_MIN_CONFIDENCE = 0.6;

export async function checkStructure(input: StructureCheckInput, deps: StructureCheckDeps = {}): Promise<StructureCheckResult> {
  const started = Date.now();
  const model = deps.model ?? env.GEMINI_JUDGE_MODEL;
  const unknown = (error: string): StructureCheckResult => ({ verdict: "unknown", issues: [], error, model, latencyMs: Date.now() - started });
  const apiKey = deps.apiKey ?? env.GEMINI_API_KEY;
  if (!apiKey) return unknown("not_configured");
  const url = buildGeminiUrl(model);
  try {
    assertKeyNotInUrl(url, apiKey);
  } catch {
    return unknown("not_configured");
  }
  const shrink = deps.shrink ?? defaultShrink;
  let before = input.before;
  let after = input.after;
  try {
    [before, after] = await Promise.all([shrink(input.before.base64, input.before.mimeType), shrink(input.after.base64, input.after.mimeType)]);
  } catch {
    /* send full size */
  }
  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { text: buildJudgePrompt(input.declutter) },
          { text: "FIRST image (original):" },
          { inlineData: { mimeType: before.mimeType, data: before.base64 } },
          { text: "SECOND image (edit):" },
          { inlineData: { mimeType: after.mimeType, data: after.base64 } },
        ],
      },
    ],
    generationConfig: { responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA, temperature: 0 },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? JUDGE_TIMEOUT_MS_DEFAULT);
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body,
      signal: controller.signal,
    });
    let data: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>; usageMetadata?: unknown; error?: { message?: string } };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      return unknown(`non_json_${res.status}`);
    }
    if (!res.ok || data.error) return unknown(`http_${res.status}`);
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    const parsed = parseJudgeAnswer(text);
    if (!parsed) return unknown("unparseable");
    const usage = pickUsage(data.usageMetadata);
    if (parsed.preserved) return { verdict: "pass", issues: [], error: null, model, latencyMs: Date.now() - started, usage };
    if (parsed.confidence < FAIL_MIN_CONFIDENCE) return { verdict: "unknown", issues: parsed.changes, error: "low_confidence", model, latencyMs: Date.now() - started, usage };
    return { verdict: "fail", issues: parsed.changes, error: null, model, latencyMs: Date.now() - started, usage };
  } catch (e) {
    const aborted = controller.signal.aborted || (e instanceof Error && e.name === "AbortError");
    return unknown(aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
}

/** Downscale with sharp when available; returns the input untouched otherwise. */
async function defaultShrink(base64: string, mimeType: string): Promise<{ base64: string; mimeType: string }> {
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
