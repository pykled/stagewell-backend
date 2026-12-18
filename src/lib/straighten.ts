/**
 * Deterministic pre-staging straightening (2026-12-17 feedback: 0.5x phone
 * photos arrive tilted / keystoned, and the image model "fixes" that by
 * re-framing the room, which also rebuilds the architecture).
 *
 * What it does: finds the near-vertical structural edges in the photo (door
 * and window frames, wall corners, cabinet sides), fits
 *
 *     angle(x) = roll + keystone * (x - centreX)
 *
 * and applies the inverse as a plain geometric warp: a rotation of `roll` and
 * a vertical-keystone homography, then the smallest centred crop that removes
 * the empty corners. No generative step, no content change, no resampling
 * beyond one bilinear pass. Every decision is capped and skipped when the
 * evidence is weak:
 *   - |roll| <= MAX_ROLL_DEG, keystone at the image edge <= MAX_KEYSTONE_DEG
 *   - crop keeps >= MIN_KEEP of each dimension (else skip)
 *   - >= MIN_LINES agreeing vertical lines with RMS residual <= MAX_RMS_DEG
 *   - anything below MIN_CORRECTION_DEG is left alone (not worth a resample)
 * On any failure the caller keeps the original bytes (fail open).
 *
 * Conventions: image y grows downward. A line's angle is atan(dx/dy) in degrees:
 * positive when the line leans right going DOWN the image (its top leans left).
 */
import type { Sharp } from "sharp";

type SharpFactory = typeof import("sharp").default;

export const STRAIGHTEN_LIMITS = {
  /** Largest roll we correct; above this the photo is left alone (it is not a "small" fix). */
  MAX_ROLL_DEG: 4,
  /** Largest keystone (vertical-line angle at the left/right image edge) we correct. */
  MAX_KEYSTONE_DEG: 4,
  /** Minimum corrected amount; below this the input is returned untouched. */
  MIN_CORRECTION_DEG: 0.3,
  /** Smallest fraction of width/height the crop may keep. 4° roll on 4:3 needs ~0.917. */
  MIN_KEEP: 0.9,
  /** Analysis width (px); the full-resolution image is only touched by the final warp. */
  ANALYSIS_WIDTH: 720,
  /** Edge orientation window around vertical that counts as a candidate line. */
  THETA_RANGE_DEG: 12,
  THETA_STEP_DEG: 0.25,
  /** Minimum line support as a fraction of the analysis height (a door frame is 30%+). */
  MIN_LINE_SUPPORT: 0.12,
  MAX_LINES: 16,
  MIN_LINES: 3,
  /**
   * Keystone is only estimated with this many inliers spread over this fraction
   * of the width, and only applied above MIN_KEYSTONE_DEG: a handful of lines
   * gives a convincing-looking but wrong slope (seen on a rotated test image).
   */
  MIN_KEYSTONE_LINES: 6,
  MIN_KEYSTONE_SPREAD: 0.5,
  MIN_KEYSTONE_DEG: 1.0,
  MAX_RMS_DEG: 0.7,
  MIN_CONFIDENCE: 0.5,
  /** Full-resolution pixel budget for the warp (phones send <= 2048 px edges via the app). */
  MAX_PIXELS: 6_500_000,
} as const;

export interface DetectedLine {
  /** Angle from vertical in degrees (see conventions). */
  thetaDeg: number;
  /** x where the line crosses the centre row, in analysis pixels. */
  x0: number;
  /** Edge pixels that voted for the line (≈ visible length in analysis pixels). */
  support: number;
}

export interface StraightenEstimate {
  rollDeg: number;
  /** Vertical-line angle at the right image edge minus at the centre (deg); 0 when not estimated. */
  keystoneEdgeDeg: number;
  /** Keystone slope in deg per analysis pixel. */
  keystonePerPx: number;
  lines: DetectedLine[];
  inliers: number;
  rmsDeg: number;
  confidence: number;
  analysisWidth: number;
  analysisHeight: number;
}

export type StraightenReason =
  | "ok"
  | "disabled"
  | "unavailable"
  | "too_large"
  | "no_lines"
  | "low_confidence"
  | "below_threshold"
  | "over_cap"
  | "crop_too_large"
  | "error";

export interface StraightenInfo {
  applied: boolean;
  reason: StraightenReason;
  rollDeg: number;
  keystoneEdgeDeg: number;
  lines: number;
  confidence: number;
  /** Fraction of each dimension kept after the crop (1 = no crop). */
  keep: number;
  width: number;
  height: number;
  ms: number;
}

export interface StraightenResult {
  buf: Buffer;
  mimeType: "image/jpeg";
  info: StraightenInfo;
}

let sharpFactory: SharpFactory | null | undefined;
async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpFactory !== undefined) return sharpFactory;
  try {
    sharpFactory = (await import("sharp")).default;
  } catch (e) {
    console.error(`[Straighten] sharp unavailable: ${(e as Error).message}`);
    sharpFactory = null;
  }
  return sharpFactory;
}

const DEG = Math.PI / 180;
/** Edge pixels within this many analysis px of a coarse Hough line refine it. */
const REFINE_PX = 2.5;

// ─── 1. Edge orientation + Hough over near-vertical lines ─────────────────────

/**
 * Detect near-vertical lines in an 8-bit greyscale image (row-major, no padding).
 * Pure function; exported for tests with synthetic images.
 */
export function detectVerticalLines(gray: Uint8Array, w: number, h: number, L = STRAIGHTEN_LIMITS): DetectedLine[] {
  if (w < 32 || h < 32) return [];
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const thetaBins = Math.round((2 * L.THETA_RANGE_DEG) / L.THETA_STEP_DEG) + 1;
  const xStep = 2;
  const xBins = Math.ceil(w / xStep) + 1;
  const acc = new Float32Array(thetaBins * xBins);

  // Sobel magnitude; threshold relative to the image's own gradient energy so dim
  // and bright photos behave the same.
  const gxArr = new Int16Array(w * h);
  const gyArr = new Int16Array(w * h);
  let sumMag = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const g = (k: number) => gray[k] as number;
      const gx = -g(i - w - 1) + g(i - w + 1) - 2 * g(i - 1) + 2 * g(i + 1) - g(i + w - 1) + g(i + w + 1);
      const gy = -g(i - w - 1) - 2 * g(i - w) - g(i - w + 1) + g(i + w - 1) + 2 * g(i + w) + g(i + w + 1);
      gxArr[i] = gx;
      gyArr[i] = gy;
      sumMag += Math.abs(gx) + Math.abs(gy);
      n++;
    }
  }
  const meanMag = n ? sumMag / n : 0;
  const thresh = Math.max(40, meanMag * 2.5);
  // Only edges whose gradient is mostly horizontal (i.e. near-vertical edges)
  // vote; the ±20° gate is looser than the search window so a noisy per-pixel
  // orientation never drops a real line.
  const tanGate = Math.tan(20 * DEG);
  const tans = new Float32Array(thetaBins);
  for (let t = 0; t < thetaBins; t++) tans[t] = Math.tan((t * L.THETA_STEP_DEG - L.THETA_RANGE_DEG) * DEG);

  const edgeX: number[] = [];
  const edgeY: number[] = [];
  const edgeW: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    const dy = y - cy;
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = gxArr[i] as number;
      const gy = gyArr[i] as number;
      const ax = Math.abs(gx);
      if (ax + Math.abs(gy) < thresh) continue;
      if (Math.abs(gy) > ax * tanGate) continue;
      edgeX.push(x);
      edgeY.push(y);
      edgeW.push(ax);
      // Classic Hough over the whole near-vertical window: each edge pixel votes
      // once per angle for the line through it at that angle (x0 = x - tanθ·dy).
      for (let t = 0; t < thetaBins; t++) {
        const x0 = x - (tans[t] as number) * dy;
        if (x0 < 0 || x0 >= w) continue;
        const xb = Math.round(x0 / xStep);
        const k = t * xBins + xb;
        acc[k] = (acc[k] as number) + 1;
      }
    }
  }

  // Peak picking with non-maximum suppression.
  const edgeUsedArr = new Uint8Array(edgeX.length);
  const minSupport = h * L.MIN_LINE_SUPPORT;
  const lines: DetectedLine[] = [];
  const suppressT = Math.round(1.5 / L.THETA_STEP_DEG);
  const suppressX = Math.round(10 / xStep);
  for (let k = 0; k < L.MAX_LINES; k++) {
    let best = 0;
    let bi = -1;
    for (let i = 0; i < acc.length; i++) {
      const v = acc[i] as number;
      if (v > best) {
        best = v;
        bi = i;
      }
    }
    if (bi < 0 || best < minSupport) break;
    const tb = Math.floor(bi / xBins);
    const xb = bi - tb * xBins;
    const theta0 = tb * L.THETA_STEP_DEG - L.THETA_RANGE_DEG;
    const x00 = xb * xStep;
    // Clear the peak's neighbourhood so the next pick is a different line.
    for (let t = Math.max(0, tb - suppressT); t <= Math.min(thetaBins - 1, tb + suppressT); t++) {
      for (let xx = Math.max(0, xb - suppressX); xx <= Math.min(xBins - 1, xb + suppressX); xx++) acc[t * xBins + xx] = 0;
    }
    // Sub-bin refinement: weighted least squares x = x0 + m·dy over the edge
    // pixels within REFINE_PX of the coarse line. Gives ~0.1° angles where the
    // accumulator alone is limited to the bin size.
    const tan0 = Math.tan(theta0 * DEG);
    let Sw = 0, Sd = 0, Sx = 0, Sdd = 0, Sdx = 0, cnt = 0;
    for (let e = 0; e < edgeX.length; e++) {
      if (edgeUsedArr[e]) continue;
      const dy = (edgeY[e] as number) - cy;
      const ex = edgeX[e] as number;
      if (Math.abs(ex - (x00 + tan0 * dy)) > REFINE_PX) continue;
      const wt = edgeW[e] as number;
      Sw += wt; Sd += wt * dy; Sx += wt * ex; Sdd += wt * dy * dy; Sdx += wt * dy * ex; cnt++;
    }
    const det = Sw * Sdd - Sd * Sd;
    let thetaDeg = theta0;
    let x0 = x00;
    if (cnt >= 8 && Math.abs(det) > 1e-6) {
      const m = (Sw * Sdx - Sd * Sx) / det;
      x0 = (Sx - m * Sd) / Sw;
      thetaDeg = Math.atan(m) / DEG;
    }
    // Vote removal: un-vote the pixels that belong to this line so its Hough
    // "butterfly" cannot come back as a second, slightly rotated line.
    const tanR = Math.tan(thetaDeg * DEG);
    let removed = 0;
    for (let e = 0; e < edgeX.length; e++) {
      if (edgeUsedArr[e]) continue;
      const dy = (edgeY[e] as number) - cy;
      const ex = edgeX[e] as number;
      if (Math.abs(ex - (x0 + tanR * dy)) > REFINE_PX) continue;
      edgeUsedArr[e] = 1;
      removed++;
      for (let t = 0; t < thetaBins; t++) {
        const xx0 = ex - (tans[t] as number) * dy;
        if (xx0 < 0 || xx0 >= w) continue;
        const k = t * xBins + Math.round(xx0 / xStep);
        acc[k] = Math.max(0, (acc[k] as number) - 1);
      }
    }
    const dup = lines.some((l) => Math.abs(l.x0 - x0) < 6 && Math.abs(l.thetaDeg - thetaDeg) < 1);
    if (!dup && removed >= minSupport * 0.5) lines.push({ thetaDeg, x0, support: removed });
  }

  return lines;
}

// ─── 2. Robust fit: theta = roll + keystone * (x0 - cx) ───────────────────────

export function estimateFromLines(lines: DetectedLine[], w: number, h: number, L = STRAIGHTEN_LIMITS): StraightenEstimate {
  const cx = (w - 1) / 2;
  const empty: StraightenEstimate = {
    rollDeg: 0, keystoneEdgeDeg: 0, keystonePerPx: 0, lines, inliers: 0, rmsDeg: 0, confidence: 0, analysisWidth: w, analysisHeight: h,
  };
  if (lines.length < L.MIN_LINES) return empty;

  // Weighted least squares with Tukey-style reweighting (3 rounds).
  const wts = lines.map((l) => l.support);
  let a = 0;
  let b = 0;
  let useKeystone = false;
  let inlierIdx: number[] = lines.map((_, i) => i);
  for (let round = 0; round < 4; round++) {
    const idx = inlierIdx;
    if (idx.length < 2) return empty;
    const xs = idx.map((i) => (lines[i]?.x0 ?? cx) - cx);
    const spread = (Math.max(...xs) - Math.min(...xs)) / w;
    useKeystone = idx.length >= L.MIN_KEYSTONE_LINES && spread >= L.MIN_KEYSTONE_SPREAD;
    let Sw = 0, Sx = 0, Sy = 0, Sxx = 0, Sxy = 0;
    for (const i of idx) {
      const wt = wts[i] ?? 0;
      const x = (lines[i]?.x0 ?? cx) - cx;
      const y = lines[i]?.thetaDeg ?? 0;
      Sw += wt; Sx += wt * x; Sy += wt * y; Sxx += wt * x * x; Sxy += wt * x * y;
    }
    if (useKeystone) {
      const det = Sw * Sxx - Sx * Sx;
      if (Math.abs(det) < 1e-9) useKeystone = false;
      else {
        b = (Sw * Sxy - Sx * Sy) / det;
        a = (Sy - b * Sx) / Sw;
      }
    }
    if (!useKeystone) {
      b = 0;
      a = Sy / Sw;
    }
    const resid = lines.map((l) => l.thetaDeg - (a + b * (l.x0 - cx)));
    const next = lines.map((_, i) => i).filter((i) => Math.abs(resid[i] ?? Infinity) <= 1.0);
    if (next.length === idx.length && next.every((v, i) => v === idx[i])) break;
    inlierIdx = next;
  }
  if (inlierIdx.length < L.MIN_LINES) return { ...empty, inliers: inlierIdx.length };
  let se = 0;
  let sup = 0;
  for (const i of inlierIdx) {
    const l = lines[i];
    if (!l) continue;
    const r = l.thetaDeg - (a + b * (l.x0 - cx));
    se += r * r;
    sup += l.support;
  }
  const rms = Math.sqrt(se / inlierIdx.length);
  // Confidence: enough agreeing edge length (1.5 image heights ⇒ 1) × tight fit.
  const confidence = Math.min(1, sup / (1.5 * h)) * Math.max(0, 1 - rms / 1.0);
  return {
    rollDeg: a,
    keystonePerPx: b,
    keystoneEdgeDeg: b * (w / 2),
    lines,
    inliers: inlierIdx.length,
    rmsDeg: rms,
    confidence,
    analysisWidth: w,
    analysisHeight: h,
  };
}

// ─── 3. Decide what to apply ──────────────────────────────────────────────────

export interface Correction {
  rollDeg: number;
  /** Keystone slope in radians per FULL-RESOLUTION pixel. */
  keystoneRadPerPx: number;
  keystoneEdgeDeg: number;
}

export function decideCorrection(est: StraightenEstimate, fullWidth: number, L = STRAIGHTEN_LIMITS): { correction: Correction | null; reason: StraightenReason } {
  if (est.lines.length < L.MIN_LINES) return { correction: null, reason: "no_lines" };
  if (est.inliers < L.MIN_LINES || est.rmsDeg > L.MAX_RMS_DEG || est.confidence < L.MIN_CONFIDENCE) {
    return { correction: null, reason: "low_confidence" };
  }
  const roll = est.rollDeg;
  const kEdge = est.keystoneEdgeDeg;
  if (Math.abs(roll) > L.MAX_ROLL_DEG || Math.abs(kEdge) > L.MAX_KEYSTONE_DEG) return { correction: null, reason: "over_cap" };
  const applyKeystone = Math.abs(kEdge) >= L.MIN_KEYSTONE_DEG;
  const applyRoll = Math.abs(roll) >= L.MIN_CORRECTION_DEG;
  if (!applyKeystone && !applyRoll) return { correction: null, reason: "below_threshold" };
  const scale = fullWidth / est.analysisWidth;
  return {
    correction: {
      rollDeg: applyRoll ? roll : 0,
      keystoneRadPerPx: applyKeystone ? (est.keystonePerPx * DEG) / scale : 0,
      keystoneEdgeDeg: applyKeystone ? kEdge : 0,
    },
    reason: "ok",
  };
}

// ─── 4. Inverse mapping + crop ────────────────────────────────────────────────

/** Output pixel (u, v) → source coordinates, both in full-resolution pixels. */
export function inverseMap(c: Correction, w: number, h: number, u: number, v: number): [number, number] {
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const x1 = cx + (u - cx) * (1 + c.keystoneRadPerPx * (v - cy));
  const y1 = v;
  const r = c.rollDeg * DEG;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  // Rotation by −roll (see file header for the sign check).
  const x = cx + (x1 - cx) * cos + (y1 - cy) * sin;
  const y = cy - (x1 - cx) * sin + (y1 - cy) * cos;
  return [x, y];
}

/** Largest centred crop (fraction of each dimension) whose corners all map inside the source. */
export function cropKeep(c: Correction, w: number, h: number): number {
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const inside = (s: number) => {
    const hw = (s * (w - 1)) / 2;
    const hh = (s * (h - 1)) / 2;
    const corners: Array<[number, number]> = [[cx - hw, cy - hh], [cx + hw, cy - hh], [cx - hw, cy + hh], [cx + hw, cy + hh]];
    for (const [u, v] of corners) {
      const [x, y] = inverseMap(c, w, h, u, v);
      if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return false;
    }
    return true;
  };
  if (inside(1)) return 1;
  let lo = 0.5;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inside(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Bilinear warp of interleaved 8-bit RGB. Returns the cropped output buffer. */
export function warpRgb(src: Uint8Array, w: number, h: number, c: Correction, keep: number): { data: Uint8Array; width: number; height: number } {
  const ow = Math.max(1, Math.round(w * keep));
  const oh = Math.max(1, Math.round(h * keep));
  const offX = (w - ow) / 2;
  const offY = (h - oh) / 2;
  const out = new Uint8Array(ow * oh * 3);
  const maxX = w - 1;
  const maxY = h - 1;
  for (let v = 0; v < oh; v++) {
    for (let u = 0; u < ow; u++) {
      const [x, y] = inverseMap(c, w, h, u + offX, v + offY);
      const xc = x < 0 ? 0 : x > maxX ? maxX : x;
      const yc = y < 0 ? 0 : y > maxY ? maxY : y;
      const x0 = Math.floor(xc);
      const y0 = Math.floor(yc);
      const x1 = x0 < maxX ? x0 + 1 : x0;
      const y1 = y0 < maxY ? y0 + 1 : y0;
      const fx = xc - x0;
      const fy = yc - y0;
      const i00 = (y0 * w + x0) * 3;
      const i10 = (y0 * w + x1) * 3;
      const i01 = (y1 * w + x0) * 3;
      const i11 = (y1 * w + x1) * 3;
      const o = (v * ow + u) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const p00 = src[i00 + ch] as number;
        const p10 = src[i10 + ch] as number;
        const p01 = src[i01 + ch] as number;
        const p11 = src[i11 + ch] as number;
        const top = p00 + (p10 - p00) * fx;
        const bot = p01 + (p11 - p01) * fx;
        out[o + ch] = Math.round(top + (bot - top) * fy);
      }
    }
  }
  return { data: out, width: ow, height: oh };
}

// ─── 5. Entry point ───────────────────────────────────────────────────────────

export interface StraightenOptions {
  /** "on" (roll + keystone), "roll" (rotation only), "off". */
  mode?: "on" | "roll" | "off";
  jpegQuality?: number;
  /** Tests / dev harness only: override individual limits. */
  limits?: Partial<typeof STRAIGHTEN_LIMITS>;
}

/**
 * Analyse and, when justified, straighten a photo. Returns the (possibly
 * untouched) image plus a record of what was measured and why. Never throws.
 * When nothing is applied, `buf` is the ORIGINAL input (no re-encode).
 */
export async function straightenImage(input: Buffer, options: StraightenOptions = {}): Promise<{ buf: Buffer; mimeType: string | null; info: StraightenInfo }> {
  const t0 = Date.now();
  const mode = options.mode ?? "on";
  const base = (reason: StraightenReason, extra: Partial<StraightenInfo> = {}): StraightenInfo => ({
    applied: false, reason, rollDeg: 0, keystoneEdgeDeg: 0, lines: 0, confidence: 0, keep: 1, width: 0, height: 0, ms: Date.now() - t0, ...extra,
  });
  if (mode === "off") return { buf: input, mimeType: null, info: base("disabled") };
  const sharp = await loadSharp();
  if (!sharp) return { buf: input, mimeType: null, info: base("unavailable") };
  try {
    const L = { ...STRAIGHTEN_LIMITS, ...(options.limits ?? {}) };
    const img: Sharp = sharp(input, { failOn: "error", limitInputPixels: L.MAX_PIXELS * 4 }).rotate();
    const meta = await img.metadata();
    // metadata() reports the STORED size, before .rotate() auto-orients. EXIF
    // orientations 5-8 transpose the image, so swap to the displayed size
    // (Checker r1 MED-1: the warp walked the oriented buffer with the wrong stride).
    const transposed = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8;
    const w = (transposed ? meta.height : meta.width) ?? 0;
    const h = (transposed ? meta.width : meta.height) ?? 0;
    if (!w || !h) return { buf: input, mimeType: null, info: base("error") };
    if (w * h > L.MAX_PIXELS) return { buf: input, mimeType: null, info: base("too_large", { width: w, height: h }) };

    const aw = Math.min(L.ANALYSIS_WIDTH, w);
    const { data: gray, info: gi } = await img.clone().resize({ width: aw }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const lines = detectVerticalLines(new Uint8Array(gray.buffer, gray.byteOffset, gray.byteLength), gi.width, gi.height, L);
    const est = estimateFromLines(lines, gi.width, gi.height, L);
    if (process.env.STRAIGHTEN_DEBUG) console.error(JSON.stringify({ lines: lines.map((l) => [round2(l.thetaDeg), Math.round(l.x0), Math.round(l.support)]), roll: round2(est.rollDeg), kEdge: round2(est.keystoneEdgeDeg), inliers: est.inliers, rms: round2(est.rmsDeg), conf: round2(est.confidence) }));
    const common = { rollDeg: round2(est.rollDeg), keystoneEdgeDeg: round2(est.keystoneEdgeDeg), lines: lines.length, confidence: round2(est.confidence), width: w, height: h };
    const decided = decideCorrection(est, w, L);
    if (!decided.correction) return { buf: input, mimeType: null, info: base(decided.reason, common) };
    const c = decided.correction;
    if (mode === "roll") {
      c.keystoneRadPerPx = 0;
      c.keystoneEdgeDeg = 0;
      if (Math.abs(c.rollDeg) < L.MIN_CORRECTION_DEG) return { buf: input, mimeType: null, info: base("below_threshold", common) };
    }
    const keep = cropKeep(c, w, h);
    if (keep < L.MIN_KEEP) return { buf: input, mimeType: null, info: base("crop_too_large", { ...common, keep: round2(keep) }) };

    const { data: rgb, info: ri } = await img.clone().removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    // Belt and braces: the warp must use the dimensions of the buffer it walks.
    if (ri.width !== w || ri.height !== h || ri.channels !== 3) return { buf: input, mimeType: null, info: base("error", common) };
    const warped = warpRgb(new Uint8Array(rgb.buffer, rgb.byteOffset, rgb.byteLength), w, h, c, keep);
    const out = await sharp(Buffer.from(warped.data.buffer, warped.data.byteOffset, warped.data.byteLength), { raw: { width: warped.width, height: warped.height, channels: 3 } })
      .jpeg({ quality: options.jpegQuality ?? 92, mozjpeg: true })
      .toBuffer();
    return {
      buf: out,
      mimeType: "image/jpeg",
      info: {
        applied: true,
        reason: "ok",
        rollDeg: round2(c.rollDeg),
        keystoneEdgeDeg: round2(c.keystoneEdgeDeg),
        lines: lines.length,
        confidence: round2(est.confidence),
        keep: round2(keep),
        width: warped.width,
        height: warped.height,
        ms: Date.now() - t0,
      },
    };
  } catch (e) {
    console.error(`[Straighten] failed: ${(e as Error).message}`);
    return { buf: input, mimeType: null, info: base("error") };
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
