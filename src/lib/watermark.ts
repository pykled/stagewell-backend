/**
 * Server-side watermark for free-plan staged photos: the /api/stage response
 * (lib/stage.ts `watermarkForResponse`) and the public listing page /l/:id.
 *
 * Why here: the app watermarks free-tier results on the device, but the clean
 * image is what gets stored, so the public page used to hand it out to anyone
 * with the link (VALUE_PACKAGE §B P5 "clean-image bypass"). This closes it.
 *
 * How: `sharp` composites the same logo the app uses (public/stagewell-watermark.png)
 * two ways:
 *   - a sparse, low-opacity, staggered (brick) tile over the whole image, so a crop
 *     cannot remove the mark, with a clean exclusion zone cut out around the corner
 *     badge so the two never overlap (2026-12-17 feedback: "too heavy, runs behind
 *     the solid logo");
 *   - one solid badge in the bottom-left corner, sized and placed EXACTLY where the
 *     1.0.18 app draws its own on-device badge (15 % of the width, 20 px padding),
 *     so an app that still marks on device paints over the same pixels instead of
 *     adding a second logo. 1.0.21+ skips the device mark when `watermark_applied`.
 * No text is rendered (SVG text needs system fonts, which a Nixpacks image does
 * not ship), so the output is identical on macOS and Railway. The California
 * AB 723 disclosure label / QR are drawn by the app at export time, on top.
 *
 * Fail closed: if sharp cannot load or the image cannot be decoded, callers get
 * `null` and must NOT fall back to the clean bytes. /health reports `watermark`.
 */
import type { Sharp } from "sharp";

type SharpFactory = typeof import("sharp").default;

const LOGO_URL = new URL("../../public/stagewell-watermark.png", import.meta.url);

/** Tile geometry (fractions of the image width unless noted). Exported for tests. */
export const WATERMARK_GEOMETRY = {
  /** Logo width inside the tile. */
  tileWidthFraction: 0.14,
  /** Tile alpha (was 0.45; the shadow underneath scales with it). */
  tileOpacity: 0.28,
  /** Horizontal gap between logos on a row, as a multiple of the logo width (was 0.5). */
  tileGapX: 1.0,
  /** Vertical gap between rows, as a multiple of the logo height (was ~0.5). Rows are staggered. */
  tileGapY: 1.8,
  /** Corner badge: same as the app's on-device mark (lib/watermark.ts in the app). */
  badgeWidthFraction: 0.15,
  badgePaddingPx: 20,
  badgeOpacity: 1,
  /** Exclusion zone around the badge where the tile is cut out, as multiples of the badge size. */
  exclusionPadX: 0.5,
  exclusionPadY: 1.0,
} as const;

const JPEG_QUALITY = 84;

/**
 * DoS guards (Checker H1). A tiny, highly compressible JPEG can claim 16000x16000
 * and cost ~2 GB to decode; users can upload arbitrary objects to their own
 * folder, so everything here is attacker-sized.
 */
export const MAX_INPUT_PIXELS = 30_000_000; // ~6500x4600; phones shoot 12 Mpx, staged output is 1K-2K
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const OPERATION_TIMEOUT_S = 10;
const MAX_CONCURRENT = 2;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;

let active = 0;
const cache = new Map<string, Uint8Array>(); // insertion order = LRU order
let cacheBytes = 0;

/** Tests only. */
export function resetWatermarkState(): void {
  cache.clear();
  cacheBytes = 0;
  active = 0;
}

/** True when `watermarkJpeg` would refuse new work right now (callers answer 503 + Retry-After). */
export function watermarkBusy(): boolean {
  return active >= MAX_CONCURRENT;
}

/** Cached watermarked bytes for `key` (e.g. storage path), refreshed as most-recently-used. */
export function watermarkCacheGet(key: string): Uint8Array | null {
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function watermarkCachePut(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength > CACHE_MAX_BYTES / 4) return;
  const prev = cache.get(key);
  if (prev) cacheBytes -= prev.byteLength;
  cache.delete(key);
  cache.set(key, bytes);
  cacheBytes += bytes.byteLength;
  for (const k of cache.keys()) {
    if (cacheBytes <= CACHE_MAX_BYTES) break;
    cacheBytes -= cache.get(k)!.byteLength;
    cache.delete(k);
  }
}

let sharpFactory: SharpFactory | null | undefined;
let logoBytes: Uint8Array | null | undefined;

async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpFactory !== undefined) return sharpFactory;
  try {
    sharpFactory = (await import("sharp")).default;
    sharpFactory.concurrency(MAX_CONCURRENT); // libvips threads per job; keeps one decode from taking every core
  } catch (e) {
    console.error(`[Watermark] sharp unavailable: ${(e as Error).message}`);
    sharpFactory = null;
  }
  return sharpFactory;
}

async function loadLogo(): Promise<Uint8Array | null> {
  if (logoBytes !== undefined) return logoBytes;
  try {
    const f = Bun.file(LOGO_URL);
    logoBytes = (await f.exists()) ? new Uint8Array(await f.arrayBuffer()) : null;
    if (!logoBytes) console.error("[Watermark] logo asset missing: public/stagewell-watermark.png");
  } catch (e) {
    console.error(`[Watermark] logo read failed: ${(e as Error).message}`);
    logoBytes = null;
  }
  return logoBytes;
}

/** "ok" when the watermark pipeline can run; "unavailable" otherwise. Cheap after the first call. */
export async function watermarkStatus(): Promise<"ok" | "unavailable"> {
  const [s, l] = await Promise.all([loadSharp(), loadLogo()]);
  return s && l ? "ok" : "unavailable";
}

/** The shipped PNG is white text at ~40% alpha; scale so its densest pixel is fully opaque before applying `opacity`. */
const NAVY = { r: 15, g: 42, b: 68 } as const;
let logoAlphaGain: number | undefined;

async function alphaGain(sharp: SharpFactory, logo: Uint8Array): Promise<number> {
  if (logoAlphaGain !== undefined) return logoAlphaGain;
  const st = await sharp(logo).ensureAlpha().stats();
  const max = st.channels[3]?.max ?? 255;
  logoAlphaGain = max > 0 ? 255 / max : 1;
  return logoAlphaGain;
}

/** Where the white glyphs land inside a `logoAt` canvas (shadow extend + offset). */
const GLYPH_INSET = 2;

/**
 * Logo scaled to `width` px, white with a soft navy shadow underneath so it reads
 * on white walls as well as dark floors, alpha multiplied by `opacity`. PNG bytes
 * plus the glyph box size. The canvas is the glyph box plus GLYPH_INSET on each side.
 */
async function logoAt(sharp: SharpFactory, logo: Uint8Array, width: number, opacity: number): Promise<{ png: Buffer; glyphW: number; glyphH: number; canvasW: number; canvasH: number }> {
  const gain = await alphaGain(sharp, logo);
  const w = Math.max(16, Math.round(width));
  const scaled: Sharp = sharp(logo).resize({ width: w }).ensureAlpha();
  const meta = await scaled.metadata();
  const h = meta.height ?? Math.round((w * 55) / 150);
  const white = await scaled.clone().linear([1, 1, 1, gain * opacity], [0, 0, 0, 0]).png().toBuffer();
  const shadow = await scaled
    .clone()
    .linear([0, 0, 0, gain * opacity * 0.9], [NAVY.r, NAVY.g, NAVY.b, 0])
    .extend({ top: GLYPH_INSET, bottom: GLYPH_INSET, left: GLYPH_INSET, right: GLYPH_INSET, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .blur(1.4)
    .png()
    .toBuffer();
  const sh = await sharp(shadow).metadata();
  const canvasW = w + GLYPH_INSET * 2;
  const canvasH = sh.height ?? h + GLYPH_INSET * 2;
  const png = await sharp({ create: { width: canvasW, height: canvasH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([
      { input: shadow, left: 0, top: 0, blend: "over" },
      { input: white, left: GLYPH_INSET, top: GLYPH_INSET, blend: "over" },
    ])
    .png()
    .toBuffer();
  return { png, glyphW: w, glyphH: h, canvasW, canvasH };
}

/** Badge rectangle (glyph box) in image coordinates: identical to the app's on-device mark. */
export function badgeRect(w: number, h: number, logoAspect = 55 / 150): { left: number; top: number; width: number; height: number } {
  const g = WATERMARK_GEOMETRY;
  const width = Math.max(16, Math.round(w * g.badgeWidthFraction));
  const height = Math.round(width * logoAspect);
  return { left: g.badgePaddingPx, top: Math.max(0, h - g.badgePaddingPx - height), width, height };
}

/** Rectangle the tile is cut out of: the badge plus padding, clamped to the image. */
export function exclusionRect(w: number, h: number, badge: { left: number; top: number; width: number; height: number }): { left: number; top: number; width: number; height: number } {
  const g = WATERMARK_GEOMETRY;
  const px = Math.round(badge.width * g.exclusionPadX);
  const py = Math.round(badge.height * g.exclusionPadY);
  const left = Math.max(0, badge.left - px);
  const top = Math.max(0, badge.top - py);
  const right = Math.min(w, badge.left + badge.width + px);
  const bottom = Math.min(h, badge.top + badge.height + py);
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/**
 * Watermark a staged photo. Returns JPEG bytes with the same dimensions, or
 * `null` when the pipeline is unavailable or the input is not an image.
 */
export async function watermarkJpeg(input: Uint8Array, cacheKey?: string): Promise<Uint8Array | null> {
  if (input.byteLength > MAX_INPUT_BYTES) return null;
  const cached = cacheKey ? watermarkCacheGet(cacheKey) : null;
  if (cached) return cached;
  const [sharp, logo] = await Promise.all([loadSharp(), loadLogo()]);
  if (!sharp || !logo) return null;
  if (active >= MAX_CONCURRENT) return null;
  active++;
  try {
    const base = sharp(input, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS }).rotate().timeout({ seconds: OPERATION_TIMEOUT_S });
    const meta = await base.metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h || w * h > MAX_INPUT_PIXELS) return null;
    const g = WATERMARK_GEOMETRY;

    const [tileLogo, badgeLogo] = await Promise.all([
      logoAt(sharp, logo, w * g.tileWidthFraction, g.tileOpacity),
      logoAt(sharp, logo, w * g.badgeWidthFraction, g.badgeOpacity),
    ]);

    // Staggered (brick) tile cell: two logos, the second offset by half a cell in
    // both axes, so rows do not line up and a crop still catches a mark.
    const cellW = Math.round(tileLogo.canvasW * (1 + g.tileGapX));
    const cellH = Math.round(tileLogo.canvasH * (1 + g.tileGapY)) * 2;
    const cell = await sharp({ create: { width: cellW, height: cellH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([
        { input: tileLogo.png, left: 0, top: 0, blend: "over" },
        { input: tileLogo.png, left: Math.round(cellW / 2), top: Math.round(cellH / 2), blend: "over" },
      ])
      .png()
      .toBuffer();

    // Full-size tile layer with the badge zone punched out (dest-out), so the
    // tile never runs behind or across the solid corner mark.
    const badge = badgeRect(w, h, badgeLogo.glyphH / badgeLogo.glyphW);
    const hole = exclusionRect(w, h, badge);
    const tileLayer = await sharp({ create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([
        { input: cell, tile: true, blend: "over" },
        {
          input: { create: { width: hole.width, height: hole.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } },
          left: hole.left,
          top: hole.top,
          blend: "dest-out",
        },
      ])
      .png()
      .toBuffer();

    const out = await base
      .composite([
        { input: tileLayer, left: 0, top: 0, blend: "over" },
        { input: badgeLogo.png, left: Math.max(0, badge.left - GLYPH_INSET), top: Math.max(0, badge.top - GLYPH_INSET), blend: "over" },
      ])
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    const bytes = new Uint8Array(out);
    if (cacheKey) watermarkCachePut(cacheKey, bytes);
    return bytes;
  } catch (e) {
    console.error(`[Watermark] failed: ${(e as Error).message}`);
    return null;
  } finally {
    active--;
  }
}
