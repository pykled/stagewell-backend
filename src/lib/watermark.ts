/**
 * Server-side watermark for staged photos shown to the public on /l/:id when the
 * listing belongs to a free-plan account.
 *
 * Why here: the app watermarks free-tier results on the device, but the clean
 * image is what gets stored, so the public page used to hand it out to anyone
 * with the link (VALUE_PACKAGE §B P5 "clean-image bypass"). This closes it.
 *
 * How: `sharp` composites the same logo the app uses (public/stagewell-watermark.png)
 * as a low-opacity tile over the whole image plus a solid badge in the corner, so a
 * crop cannot remove it. No text is rendered (SVG text needs system fonts, which a
 * Nixpacks image does not ship), so the output is identical on macOS and Railway.
 *
 * Fail closed: if sharp cannot load or the image cannot be decoded, callers get
 * `null` and must NOT fall back to the clean bytes. /health reports `watermark`.
 */
import type { Sharp } from "sharp";

type SharpFactory = typeof import("sharp").default;

const LOGO_URL = new URL("../../public/stagewell-watermark.png", import.meta.url);
/** Tile logo width as a fraction of the image width; the gap keeps the tile sparse. */
const TILE_WIDTH_FRACTION = 0.2;
const TILE_OPACITY = 0.45;
const BADGE_WIDTH_FRACTION = 0.22;
const BADGE_OPACITY = 1;
const JPEG_QUALITY = 84;

let sharpFactory: SharpFactory | null | undefined;
let logoBytes: Uint8Array | null | undefined;

async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpFactory !== undefined) return sharpFactory;
  try {
    sharpFactory = (await import("sharp")).default;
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

/**
 * Logo scaled to `width` px, white with a soft navy shadow underneath so it reads
 * on white walls as well as dark floors, alpha multiplied by `opacity`, optional
 * transparent padding (gaps between tile repeats). PNG bytes.
 */
async function logoAt(sharp: SharpFactory, logo: Uint8Array, width: number, opacity: number, pad: number): Promise<Buffer> {
  const gain = await alphaGain(sharp, logo);
  const w = Math.max(16, Math.round(width));
  const scaled: Sharp = sharp(logo).resize({ width: w }).ensureAlpha();
  const meta = await scaled.metadata();
  const h = meta.height ?? Math.round((w * 55) / 150);
  const white = await scaled.clone().linear([1, 1, 1, gain * opacity], [0, 0, 0, 0]).png().toBuffer();
  const shadow = await scaled
    .clone()
    .linear([0, 0, 0, gain * opacity * 0.9], [NAVY.r, NAVY.g, NAVY.b, 0])
    .extend({ top: 2, bottom: 2, left: 2, right: 2, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .blur(1.4)
    .png()
    .toBuffer();
  const sh = await sharp(shadow).metadata();
  const canvasW = w + 4 + pad * 2;
  const canvasH = (sh.height ?? h + 4) + pad * 2;
  return sharp({ create: { width: canvasW, height: canvasH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([
      { input: shadow, left: pad + 1, top: pad + 1, blend: "over" },
      { input: white, left: pad + 2, top: pad + 2, blend: "over" },
    ])
    .png()
    .toBuffer();
}

/**
 * Watermark a staged photo. Returns JPEG bytes with the same dimensions, or
 * `null` when the pipeline is unavailable or the input is not an image.
 */
export async function watermarkJpeg(input: Uint8Array): Promise<Uint8Array | null> {
  const [sharp, logo] = await Promise.all([loadSharp(), loadLogo()]);
  if (!sharp || !logo) return null;
  try {
    const base = sharp(input, { failOn: "error" }).rotate(); // honour EXIF orientation once, then strip it
    const meta = await base.metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) return null;

    const tileW = w * TILE_WIDTH_FRACTION;
    const [tile, badge] = await Promise.all([
      logoAt(sharp, logo, tileW, TILE_OPACITY, Math.round(tileW * 0.25)),
      logoAt(sharp, logo, w * BADGE_WIDTH_FRACTION, BADGE_OPACITY, 0),
    ]);
    const margin = Math.max(8, Math.round(w * 0.02));

    const out = await base
      .composite([
        { input: tile, tile: true, blend: "over" },
        { input: badge, gravity: "southwest", blend: "over", left: margin, top: Math.max(0, h - margin - (await sharp(badge).metadata()).height!) },
      ])
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    return new Uint8Array(out);
  } catch (e) {
    console.error(`[Watermark] failed: ${(e as Error).message}`);
    return null;
  }
}
