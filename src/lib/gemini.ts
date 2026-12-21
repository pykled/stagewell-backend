/**
 * Server-side Gemini image generation.
 *
 * The API key lives only in the backend environment (GEMINI_API_KEY). The
 * mobile app never talks to Google directly.
 *
 * Hardening (sec/gemini-key-hardening):
 *   - the key is sent ONLY in the `x-goog-api-key` header; `assertKeyNotInUrl`
 *     refuses any request URL that carries a query string or the key itself,
 *     so a key can never land in an access log, proxy log or error message;
 *   - every HTTP attempt is metered by the spend guard (daily attempt ceiling,
 *     daily success / cost ceilings, circuit breaker on consecutive 402/403/429);
 *   - at most GEMINI_MAX_ATTEMPTS (default 2) attempts per request, never a
 *     retry on 402/403 (billing / suspended key), so a dead key cannot be
 *     hammered;
 *   - error messages from Google are truncated and redacted before they reach
 *     the caller or a log line.
 */
import { env } from "../env";
import { redact } from "./redact";
import { GeminiGuard } from "./gemini-guard";
import { postDiscordAlert } from "./alerts";

export const ROOM_TYPES = [
  "living-room",
  "bedroom",
  "kitchen",
  "dining-room",
  "bathroom",
  "office",
] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

export const STYLES = [
  "modern",
  "minimalist",
  "traditional",
  "coastal",
  "industrial",
  "scandinavian",
] as const;
export type RoomStyle = (typeof STYLES)[number];

/** The only output sizes this service will ever request. 4K is intentionally absent. */
export const IMAGE_SIZES = ["1K", "2K"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export function isImageSize(v: unknown): v is ImageSize {
  return typeof v === "string" && (IMAGE_SIZES as readonly string[]).includes(v);
}

const ROOM_LABELS: Record<RoomType, string> = {
  "living-room": "Living Room",
  bedroom: "Bedroom",
  kitchen: "Kitchen",
  "dining-room": "Dining Room",
  bathroom: "Bathroom",
  office: "Office",
};

const STYLE_LABELS: Record<RoomStyle, string> = {
  modern: "Modern",
  minimalist: "Minimalist",
  traditional: "Traditional",
  coastal: "Coastal",
  industrial: "Industrial",
  scandinavian: "Scandinavian",
};

export const FURNITURE_BY_ROOM: Record<RoomType, string> = {
  bedroom:
    "Queen/king bed with stylish bedding against the main wall, two nightstands with elegant table lamps, a decorative headboard, a cozy throw blanket, wall art only on bare wall. If a window is on the wall behind the bed, the headboard sits below the window sill and the window, its frame and its blinds stay fully visible above it: no art, mirror or panel in its place",
  "living-room":
    "Comfortable sofa with accent pillows, coffee table with decorative items, accent chair, floor lamp, gallery wall or large statement art piece, floating shelves with curated decor",
  kitchen:
    "Bar stools at counter/island, small potted herbs, decorative cutting boards, stylish containers on counter, open shelving with ceramics",
  "dining-room":
    "Dining table with 4-6 chairs, wall art or large mirror, sideboard or buffet with decor, table centerpiece with candles or flowers",
  bathroom:
    "Plush towels on towel bars, decorative mirror with frame, small plant, bath mat, candles, stylish soap dispensers, wall-mounted art or prints",
  office:
    "Modern desk with ergonomic chair, desk lamp, bookshelf with books and decor, wall art or motivational prints, floating shelves, desk accessories",
};

/**
 * Structure rules shared by every staging path and style (2026-12-17 feedback:
 * the model rebuilt a sloped under-stair wall, moved a door and re-framed a
 * tilted 0.5x shot). The rules come FIRST in every prompt, are concrete about
 * irregular architecture, and forbid the "fixes" an image model likes to make.
 */
const PRESERVE_BLOCK = `THIS IS A PHOTO EDIT, NOT A NEW RENDER. The output must be the SAME PHOTOGRAPH with only movable furniture and decor changed.

BEFORE EDITING, take inventory of the input photo: count its windows, its doors and openings, and its ceiling fixtures (recessed lights, light fixtures, fans, smoke detectors, vents), and note where each wall, corner and slope meets the edges of the frame. The output must have exactly the same counts, in the same places.

NON-NEGOTIABLE - THE BUILDING AND THE CAMERA DO NOT CHANGE:
- Same camera: identical viewpoint, lens, focal length, framing, crop, aspect ratio and horizon. Do NOT straighten, rotate, zoom, re-center, re-crop or widen the view. If the photo is tilted or distorted, the result is tilted or distorted in exactly the same way. A wide-angle phone photo stays wide-angle: the same amount of ceiling, floor and side walls stays visible, and every corner, door frame and window stays at the same spot in the frame. Do not make the composition more centered or symmetric, and do not correct lens distortion or converging lines.
- Same walls: every wall stays in its exact position, length, angle and height, including sloped, angled or half walls, knee walls, soffits, bulkheads, stair undersides, alcoves, nooks, niches and chimney breasts. Same paint color and texture.
- Same windows: same number, size, position, frame, sill, blinds or coverings, and the same view outside. Never add, remove, enlarge or move a window. A window with closed blinds is still a window: keep the blinds and the window exactly as they are.
- Wall art, mirrors, shelves, headboards and furniture never cover, replace or fill a window, door or opening; they go on bare wall or below a window sill.
- Same doors and openings: same number, position, size, swing, trim and hardware. Never add, remove, move or close a door, doorway, closet, archway or pass-through.
- Same ceiling: same height, slope, beams, vaults, soffits, recessed lights, fans, vents and smoke detectors. Do not add a ceiling fixture that is not in the photo (no new smoke detector, light, fan, vent or sprinkler) and do not remove one that is.
- Same floor: same material, color, plank or tile direction, thresholds, steps and level changes.
- Same permanent elements: built-ins, cabinets, counters, columns, stairs, railings, fireplaces, radiators, outlets, switches, trim, molding and baseboards stay exactly where they are.
- If the room is awkward, cramped, irregular or oddly angled, keep it that way. Never simplify, square off, enlarge, idealize or "fix" the architecture.
- Lighting direction and window light stay the same.

If a requested furniture piece does not fit without changing the room, leave that piece out. Changing the building is never acceptable.`;

/**
 * Build the staging prompt. One shared structure block for every path and
 * style, then the task. Declutter mode removes loose items only.
 */
export function buildStagingPrompt(
  roomType: RoomType,
  style: RoomStyle,
  options: { declutterOnly?: boolean; feedback?: string } = {},
): string {
  const roomLabel = ROOM_LABELS[roomType].toLowerCase();
  const styleLabel = STYLE_LABELS[style].toLowerCase();
  const feedback = options.feedback?.trim()
    ? `\n\nA PREVIOUS ATTEMPT AT THIS EDIT WAS REJECTED because it changed the building: ${options.feedback.trim()}\nDo not repeat that. Keep those elements exactly as they are in the input photo.`
    : "";

  if (options.declutterOnly) {
    return `You are a professional virtual stager for real estate photography. Edit this ${roomLabel} photo to REMOVE the loose contents so the room appears empty and clean.

${PRESERVE_BLOCK}

REMOVE ONLY WHAT IS LOOSE (not attached to the building):
- Remove furniture, rugs, free-standing lamps, wall art and mirrors that hang on hooks, plants, boxes, clothing, electronics, free-standing appliances and personal items
- Keep everything attached to the building: blinds, curtain rods, built-in shelving, cabinets, counters, fixtures, fans, radiators, outlets, thermostats and trim
- Fill in the floor and walls behind removed items realistically, matching the existing materials, colors and lighting; the wall or floor you reveal must continue the same surface that is visible next to it
- Keep the room's natural light, shadows and perspective consistent

QUALITY REQUIREMENTS:
- Photorealistic result that looks like a real photograph of the empty room, not CGI
- No artifacts, ghosting or leftover outlines where objects were removed${feedback}

The final image should look like the SAME photograph of the same ${roomLabel}, taken from the same spot, with the loose contents removed.`;
  }

  const furniture = FURNITURE_BY_ROOM[roomType];

  return `You are a professional virtual stager for real estate photography. Edit this ${roomLabel} photo to add virtual staging.

${PRESERVE_BLOCK}

HANDLING EXISTING FURNITURE:
- If the room already has furniture, mentally remove ALL existing loose furniture and decor first
- Strip the room to its empty architectural state (walls, floors, windows, doors, built-ins only), keeping that architecture exactly as photographed
- Then virtually stage with new furniture as if starting with an empty room
- Do NOT blend old and new furniture - replace everything with cohesive new staging
- The result should look like the room was emptied and then professionally staged, from the same camera

ADD NEW STAGING (${styleLabel} style):
${furniture}
- Area rug to anchor the furniture grouping (if appropriate for the space)
- Potted plants (floor and/or tabletop)
- Keep the floor tidy: no stacks of books, boxes or loose clutter on the floor
- Coordinated accent pieces and accessories
- Ensure furniture placement makes sense for the room's actual layout and traffic flow; furniture sits in front of walls, never replaces or hides a door, window or opening

QUALITY REQUIREMENTS:
- Furniture must have realistic shadows and lighting matching the room's natural light source
- Proper scale - furniture sized appropriately for the room dimensions
- Photorealistic rendering that looks like a real photograph, not CGI
- Magazine-quality real estate photography result
- Consistent lighting throughout - new furniture should match existing light conditions${feedback}

The final image should look like the SAME photograph of this ${roomLabel}, taken from the same spot with the same lens, now beautifully staged in ${styleLabel} style.`;
}

export type GeminiErrorCode =
  | "not_configured"
  | "paused"
  | "timeout"
  | "rate_limited"
  | "billing"
  | "blocked"
  | "no_image"
  | "upstream_error";

export class GeminiError extends Error {
  code: GeminiErrorCode;
  status: number | undefined;
  retryable: boolean;
  /** HTTP attempts actually made before this error (0 when refused before any call). Recorded on the generations row so the daily seed is exact. */
  attempts = 0;
  constructor(code: GeminiErrorCode, message: string, status?: number, retryable = false) {
    // Google's error text can echo request details; keep it short and scrubbed.
    super(redact(message).slice(0, 300));
    this.name = "GeminiError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/** Token counts Gemini reports per call (`usageMetadata`). Only what cost accounting needs. */
export interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  /** Thinking tokens (billed at the output rate, not included in candidatesTokenCount). */
  thoughtsTokenCount?: number;
}

export interface GeminiImageResult {
  imageBase64: string;
  mimeType: string;
  model: string;
  latencyMs: number;
  /** Whether the request was sent with imageConfig.imageSize. */
  sizeRequested: ImageSize;
  /** HTTP attempts actually made. */
  attempts: number;
  /** usageMetadata of the successful attempt, when Gemini sent one (1.0.20: real cost per generation). */
  usage?: GeminiUsage;
}

interface GeminiResponse {
  error?: { code?: number; message?: string; status?: string };
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> };
  }>;
  usageMetadata?: GeminiUsage;
}

/** Keep only finite, non-negative integer counts; anything else is dropped (never NaN on a row). */
export function pickUsage(raw: unknown): GeminiUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: GeminiUsage = {};
  for (const k of ["promptTokenCount", "candidatesTokenCount", "totalTokenCount", "thoughtsTokenCount"] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = Math.floor(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const GEMINI_HOST = "https://generativelanguage.googleapis.com";

/** Request URL for a model. Never carries a query string. */
export function buildGeminiUrl(model: string): string {
  const safeModel = model.replace(/[^A-Za-z0-9._-]/g, "");
  return `${GEMINI_HOST}/v1beta/models/${safeModel}:generateContent`;
}

/**
 * Refuse to call Google with anything but a clean URL. Throws when the URL has
 * a query string (where `?key=` would live), a fragment, credentials, the key
 * itself, or an unexpected host.
 */
export function assertKeyNotInUrl(url: string, apiKey: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new GeminiError("not_configured", "Gemini URL is not a valid URL");
  }
  if (u.search !== "" || u.hash !== "" || u.username || u.password) {
    throw new GeminiError("not_configured", "Refusing Gemini call: URL must not carry a query string, fragment or credentials; the key goes in x-goog-api-key only");
  }
  if (apiKey && url.includes(apiKey)) {
    throw new GeminiError("not_configured", "Refusing Gemini call: API key found in the request URL");
  }
  if (u.origin !== GEMINI_HOST) {
    throw new GeminiError("not_configured", "Refusing Gemini call: unexpected host");
  }
}

const num = (v: string, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Process-wide spend guard shared by every /api/stage request. */
export const geminiGuard = new GeminiGuard({
  dailyRequestCeiling: num(env.GEMINI_DAILY_REQUEST_CEILING, 400),
  dailyAttemptCeiling: num(env.GEMINI_DAILY_ATTEMPT_CEILING, 1000),
  dailyCostCeilingUsd: num(env.GEMINI_DAILY_COST_CEILING_USD, 25),
  costUsd: { "1K": num(env.GEMINI_COST_USD_1K, 0.067), "2K": num(env.GEMINI_COST_USD_2K, 0.101) },
  breakerThreshold: Math.max(1, num(env.GEMINI_BREAKER_THRESHOLD, 3)),
  breakerCooldownMs: num(env.GEMINI_BREAKER_COOLDOWN_MS, 600_000),
  breakerBillingCooldownMs: num(env.GEMINI_BREAKER_BILLING_COOLDOWN_MS, 21_600_000),
  alert: postDiscordAlert,
});

export interface GeminiDeps {
  fetch?: typeof fetch;
  guard?: GeminiGuard;
  apiKey?: string;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Call Gemini to stage one image.
 *
 * - Timeout per attempt (GEMINI_TIMEOUT_MS, default 90 s)
 * - At most GEMINI_MAX_ATTEMPTS attempts (default 2); a retry only on 429 / 5xx /
 *   timeout and only while the guard still allows it. 402/403 never retry.
 * - If the model rejects `imageConfig` (older model / preview change), retries once
 *   without it (that retry still counts as an attempt).
 */
export async function generateStagedImage(
  params: {
    imageBase64: string;
    mimeType: string;
    prompt: string;
    size: ImageSize;
    /** Absolute epoch ms by which the whole call (all attempts) must finish. */
    deadlineAt?: number;
  },
  deps: GeminiDeps = {},
): Promise<GeminiImageResult> {
  const maybeKey = deps.apiKey ?? env.GEMINI_API_KEY;
  if (!maybeKey) {
    throw new GeminiError("not_configured", "GEMINI_API_KEY is not set");
  }
  const apiKey: string = maybeKey;
  if (!isImageSize(params.size)) {
    throw new GeminiError("not_configured", "Unsupported image size requested");
  }
  const guard = deps.guard ?? geminiGuard;
  const doFetch = deps.fetch ?? fetch;
  const doSleep = deps.sleep ?? sleep;
  const maxAttempts = Math.min(3, Math.max(1, deps.maxAttempts ?? num(env.GEMINI_MAX_ATTEMPTS, 2)));

  const model = env.GEMINI_MODEL;
  const url = buildGeminiUrl(model);
  assertKeyNotInUrl(url, apiKey);

  const perAttemptMs = Number(env.GEMINI_TIMEOUT_MS);
  const deadlineAt = params.deadlineAt ?? Date.now() + Number(env.STAGE_TOTAL_DEADLINE_MS);
  /** Minimum time worth starting another attempt with. */
  const MIN_ATTEMPT_MS = 15_000;

  const remaining = () => deadlineAt - Date.now();
  const canRetry = (attempt: number) => attempt + 1 < maxAttempts && remaining() > MIN_ATTEMPT_MS && guard.check().ok;

  const makeBody = (withImageConfig: boolean) =>
    JSON.stringify({
      contents: [
        {
          parts: [
            { text: params.prompt },
            { inlineData: { mimeType: params.mimeType, data: params.imageBase64 } },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        ...(withImageConfig && params.size !== "1K"
          ? { imageConfig: { imageSize: params.size } }
          : {}),
      },
    });

  let withImageConfig = true;
  let lastError: GeminiError | null = null;
  let attemptsMade = 0;

  try {
    return await run();
  } catch (err) {
    if (err instanceof GeminiError) err.attempts = attemptsMade;
    throw err;
  }

  async function run(): Promise<GeminiImageResult> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const started = Date.now();
    const attemptMs = Math.min(perAttemptMs, remaining());
    if (attemptMs <= 0) {
      throw lastError ?? new GeminiError("timeout", "Staging deadline exceeded before Gemini could be called", undefined, false);
    }

    // Spend guard: every HTTP attempt is metered; a tripped guard stops retries too.
    const decision = guard.beginAttempt();
    if (!decision.ok) {
      throw lastError ?? new GeminiError("paused", `Gemini calls paused (${decision.reason})`, 503, false);
    }
    attemptsMade += 1;

    // The abort scope covers BOTH the headers and the body read: image
    // responses are multi-MB JSON and a stalled body is the realistic hang.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptMs);

    let data: GeminiResponse;
    let status: number;
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: makeBody(withImageConfig),
        signal: controller.signal,
      });
      status = res.status;
      try {
        data = (await res.json()) as GeminiResponse;
      } catch (err) {
        if (controller.signal.aborted) throw err; // handled below as a timeout
        guard.recordFailure(res.status);
        lastError = new GeminiError("upstream_error", `Gemini returned non-JSON (${res.status})`, res.status, res.status >= 500);
        if (lastError.retryable && canRetry(attempt)) {
          await doSleep(1500 * (attempt + 1));
          continue;
        }
        throw lastError;
      }
    } catch (err) {
      if (err instanceof GeminiError) throw err;
      guard.recordFailure(undefined);
      const aborted = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
      lastError = new GeminiError(
        aborted ? "timeout" : "upstream_error",
        aborted ? `Gemini timed out after ${attemptMs} ms` : `Gemini request failed: ${err instanceof Error ? err.name : "error"}`,
        undefined,
        true,
      );
      if (canRetry(attempt)) {
        await doSleep(1500 * (attempt + 1));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
    const ok = status >= 200 && status < 300;

    if (!ok || data.error) {
      const msg = data.error?.message ?? `HTTP ${status}`;
      const errStatus = data.error?.code ?? status;

      // Model rejected imageConfig → retry once without it (still bounded by maxAttempts).
      if (withImageConfig && errStatus === 400 && /image_?config|image_?size/i.test(msg)) {
        console.warn(`[Gemini] imageConfig rejected by ${model}; retrying without it`);
        withImageConfig = false;
        if (attempt + 1 < maxAttempts && guard.check().ok) continue;
      }

      guard.recordFailure(errStatus);
      const billing = errStatus === 402 || errStatus === 403;
      const retryable = !billing && (errStatus === 429 || errStatus >= 500);
      lastError = new GeminiError(
        billing ? "billing" : errStatus === 429 ? "rate_limited" : "upstream_error",
        msg,
        errStatus,
        retryable,
      );
      if (retryable && canRetry(attempt)) {
        await doSleep(2000 * (attempt + 1));
        continue;
      }
      throw lastError;
    }

    if (data.promptFeedback?.blockReason) {
      // Content block is not a billing/breaker signal, but the call was made.
      guard.recordFailure(undefined);
      throw new GeminiError("blocked", `Blocked by safety filter: ${data.promptFeedback.blockReason}`, 422);
    }

    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const imagePart = parts.find((p) => p.inlineData?.data);

    if (!imagePart?.inlineData) {
      guard.recordFailure(undefined);
      const reason = candidate?.finishReason;
      if (reason && /SAFETY|PROHIBITED|BLOCK/i.test(reason)) {
        throw new GeminiError("blocked", `Generation blocked (${reason})`, 422);
      }
      throw new GeminiError("no_image", `No image in Gemini response (finishReason=${reason ?? "unknown"})`, 502);
    }

    const sizeRequested: ImageSize = withImageConfig ? params.size : "1K";
    guard.recordSuccess(sizeRequested);
    return {
      imageBase64: imagePart.inlineData.data,
      mimeType: imagePart.inlineData.mimeType || "image/png",
      model,
      latencyMs: Date.now() - started,
      sizeRequested,
      attempts: attemptsMade,
      usage: pickUsage(data.usageMetadata),
    };
  }

  throw lastError ?? new GeminiError("upstream_error", "Gemini request failed");
  }
}
