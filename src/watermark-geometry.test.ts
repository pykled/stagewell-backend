/**
 * 2026-12-17 feedback item 1: lighter, sparser tile; badge aligned with the
 * app's on-device mark; a clean exclusion zone around the badge.
 */
import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { WATERMARK_GEOMETRY, badgeRect, exclusionRect, watermarkJpeg, resetWatermarkState } from "./lib/watermark";

async function flat(w: number, h: number, v = 120): Promise<Buffer> {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: v, g: v, b: v } } }).png().toBuffer();
}

/** Mean absolute difference from `v` over a rectangle of an RGB raw buffer. */
function meanDiff(raw: Buffer, w: number, r: { left: number; top: number; width: number; height: number }, v: number): number {
  let s = 0;
  let n = 0;
  for (let y = r.top; y < r.top + r.height; y++) {
    for (let x = r.left; x < r.left + r.width; x++) {
      const i = (y * w + x) * 3;
      s += Math.abs(raw[i]! - v) + Math.abs(raw[i + 1]! - v) + Math.abs(raw[i + 2]! - v);
      n += 3;
    }
  }
  return s / n;
}

describe("watermark geometry", () => {
  test("tile is lighter and sparser than the 1.0.19 values", () => {
    expect(WATERMARK_GEOMETRY.tileOpacity).toBeLessThanOrEqual(0.3); // was 0.45
    expect(WATERMARK_GEOMETRY.tileWidthFraction).toBeLessThanOrEqual(0.16); // was 0.2
    expect(WATERMARK_GEOMETRY.tileGapX).toBeGreaterThanOrEqual(1.0); // was 0.5
    expect(WATERMARK_GEOMETRY.tileGapY).toBeGreaterThanOrEqual(1.5); // was ~0.5
  });

  test("badge matches the app's device mark exactly: 15% of width, 20px padding, bottom-left", () => {
    const b = badgeRect(1264, 848);
    expect(b.width).toBe(Math.round(1264 * 0.15));
    expect(b.left).toBe(20);
    expect(b.top + b.height).toBe(848 - 20);
  });

  test("exclusion zone contains the badge with padding and is clamped to the image", () => {
    const b = badgeRect(1264, 848);
    const e = exclusionRect(1264, 848, b);
    expect(e.left).toBeLessThanOrEqual(b.left);
    expect(e.top).toBeLessThan(b.top);
    expect(e.left + e.width).toBeGreaterThan(b.left + b.width);
    expect(e.top + e.height).toBeLessThanOrEqual(848);
    const tiny = exclusionRect(60, 40, badgeRect(60, 40));
    expect(tiny.left).toBeGreaterThanOrEqual(0);
    expect(tiny.top).toBeGreaterThanOrEqual(0);
    expect(tiny.left + tiny.width).toBeLessThanOrEqual(60);
    expect(tiny.top + tiny.height).toBeLessThanOrEqual(40);
  });
});

describe("watermarkJpeg output (pixels)", () => {
  test("the exclusion zone is clean apart from the badge, the badge is solid, the tile is faint", async () => {
    resetWatermarkState();
    const w = 1200;
    const h = 800;
    const out = await watermarkJpeg(await flat(w, h));
    expect(out).not.toBeNull();
    const raw = await sharp(Buffer.from(out!)).raw().toBuffer();
    const badge = badgeRect(w, h);
    const hole = exclusionRect(w, h, badge);

    // 1. A strip of the exclusion zone ABOVE the badge is untouched (no tile).
    const above = { left: hole.left, top: hole.top, width: hole.width, height: Math.max(1, badge.top - hole.top - 4) };
    expect(meanDiff(raw, w, above, 120)).toBeLessThan(1.5);

    // 2. The badge itself is clearly visible (white glyphs with a navy shadow over grey).
    expect(meanDiff(raw, w, badge, 120)).toBeGreaterThan(8);

    // 3. The tile in the top half is faint: visible, but far lighter than the badge.
    const topHalf = { left: 0, top: 0, width: w, height: Math.floor(h / 2) };
    const tileDiff = meanDiff(raw, w, topHalf, 120);
    expect(tileDiff).toBeGreaterThan(0.05);
    expect(tileDiff).toBeLessThan(meanDiff(raw, w, badge, 120) / 4);

    // 4. Same dimensions as the input.
    const meta = await sharp(Buffer.from(out!)).metadata();
    expect([meta.width, meta.height]).toEqual([w, h]);
  });

  test("a small image still gets a mark and the badge stays inside the frame", async () => {
    resetWatermarkState();
    const out = await watermarkJpeg(await flat(160, 100));
    expect(out).not.toBeNull();
    const meta = await sharp(Buffer.from(out!)).metadata();
    expect([meta.width, meta.height]).toEqual([160, 100]);
  });
});
