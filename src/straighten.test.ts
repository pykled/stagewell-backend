/**
 * 2026-12-17 feedback item 3: deterministic pre-staging straightening.
 * Synthetic images only (drawn with sharp); no network, no live data.
 */
import { describe, expect, test } from "bun:test";
import sharp, { type Sharp } from "sharp";
import {
  STRAIGHTEN_LIMITS,
  cropKeep,
  decideCorrection,
  detectVerticalLines,
  estimateFromLines,
  inverseMap,
  straightenImage,
  warpRgb,
  type DetectedLine,
} from "./lib/straighten";

/** A "room": light background with dark vertical bars (door/window frames) and a horizontal baseboard. */
async function roomImage(w = 1200, h = 900): Promise<Buffer> {
  const rects = [
    { x: 150, y: 60, w: 14, h: 780 },
    { x: 420, y: 120, w: 10, h: 600 },
    { x: 700, y: 90, w: 12, h: 700 },
    { x: 1010, y: 40, w: 16, h: 820 },
    { x: 0, y: 820, w: w, h: 12 },
  ]
    .map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="#2b2b2b"/>`)
    .join("");
  const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#e9e6e0"/>${rects}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

/** Rotate by `deg` with sharp and crop the empty corners away (so the test input has no black wedges). */
async function rotated(src: Buffer, deg: number): Promise<Buffer> {
  const meta = await sharp(src).metadata();
  const w = meta.width!;
  const h = meta.height!;
  const r = (Math.abs(deg) * Math.PI) / 180;
  const keep = 1 / (Math.cos(r) + (w / h) * Math.sin(r));
  const cw = Math.round(w * keep * 0.98);
  const ch = Math.round(h * keep * 0.98);
  const rot = await sharp(src).rotate(deg, { background: "#000" }).toBuffer();
  const rm = await sharp(rot).metadata();
  return sharp(rot)
    .extract({ left: Math.round((rm.width! - cw) / 2), top: Math.round((rm.height! - ch) / 2), width: cw, height: ch })
    .jpeg({ quality: 92 })
    .toBuffer();
}

describe("straighten: estimator on synthetic rooms", () => {
  test("an upright room is left alone (below threshold, not an error)", async () => {
    const res = await straightenImage(await roomImage());
    expect(res.info.applied).toBe(false);
    expect(["below_threshold", "low_confidence"]).toContain(res.info.reason);
    expect(Math.abs(res.info.rollDeg)).toBeLessThan(0.3);
  });

  // sharp's rotate(deg) is clockwise for positive deg; our roll sign is "lines lean right going down".
  for (const deg of [1.5, -2.5, 3.5]) {
    test(`a ${deg}° rotated room is measured within 0.3° and corrected`, async () => {
      const res = await straightenImage(await rotated(await roomImage(), deg));
      expect(res.info.applied).toBe(true);
      expect(res.info.reason).toBe("ok");
      expect(Math.abs(Math.abs(res.info.rollDeg) - Math.abs(deg))).toBeLessThan(0.3);
      expect(res.info.keep).toBeGreaterThanOrEqual(STRAIGHTEN_LIMITS.MIN_KEEP);
      expect(res.mimeType).toBe("image/jpeg");
      // Output is straight: measuring it again finds (almost) nothing.
      const again = await straightenImage(res.buf);
      expect(Math.abs(again.info.rollDeg)).toBeLessThan(0.35);
    });
  }

  test("a roll above the cap is skipped, never half-corrected", async () => {
    const res = await straightenImage(await rotated(await roomImage(), 6));
    expect(res.info.applied).toBe(false);
    expect(["over_cap", "crop_too_large", "low_confidence"]).toContain(res.info.reason);
  });

  test("a photo with no vertical structure is skipped", async () => {
    const noise = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: "gaussian", mean: 128, sigma: 40 } } }).jpeg().toBuffer();
    const res = await straightenImage(noise);
    expect(res.info.applied).toBe(false);
    expect(res.buf).toBe(noise); // untouched bytes, no re-encode
  });

  test("mode off returns the input untouched", async () => {
    const img = await rotated(await roomImage(), 2);
    const res = await straightenImage(img, { mode: "off" });
    expect(res.info).toMatchObject({ applied: false, reason: "disabled" });
    expect(res.buf).toBe(img);
  });

  test("a non-image never throws", async () => {
    const res = await straightenImage(Buffer.from("not an image"));
    expect(res.info.applied).toBe(false);
    expect(res.info.reason).toBe("error");
  });
});

describe("straighten: pure pieces", () => {
  test("detectVerticalLines finds the four bars of an upright room near 0°", async () => {
    const { data, info } = await sharp(await roomImage()).resize({ width: 720 }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const lines = detectVerticalLines(new Uint8Array(data), info.width, info.height);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const l of lines.slice(0, 4)) expect(Math.abs(l.thetaDeg)).toBeLessThan(0.4);
  });

  test("estimateFromLines: pure roll with no keystone when lines agree", () => {
    const lines: DetectedLine[] = [100, 250, 400, 600].map((x0) => ({ thetaDeg: 1.8, x0, support: 300 }));
    const est = estimateFromLines(lines, 720, 480);
    expect(est.rollDeg).toBeCloseTo(1.8, 5);
    expect(est.inliers).toBe(4);
    expect(est.rmsDeg).toBe(0);
  });

  test("estimateFromLines: an outlier line is rejected", () => {
    const lines: DetectedLine[] = [
      { thetaDeg: 1.0, x0: 100, support: 300 },
      { thetaDeg: 1.1, x0: 300, support: 300 },
      { thetaDeg: 0.9, x0: 500, support: 300 },
      { thetaDeg: 9.0, x0: 420, support: 120 }, // a leaning box edge
    ];
    const est = estimateFromLines(lines, 720, 480);
    expect(est.inliers).toBe(3);
    expect(est.rollDeg).toBeCloseTo(1.0, 1);
  });

  test("estimateFromLines: keystone needs many spread lines; a few central ones give roll only", () => {
    const few: DetectedLine[] = [{ thetaDeg: -1, x0: 300, support: 300 }, { thetaDeg: 0, x0: 360, support: 300 }, { thetaDeg: 1, x0: 420, support: 300 }, { thetaDeg: 1.5, x0: 450, support: 300 }];
    expect(estimateFromLines(few, 720, 480).keystoneEdgeDeg).toBe(0);
    const many: DetectedLine[] = [40, 150, 260, 360, 460, 570, 680].map((x0) => ({ thetaDeg: ((x0 - 359.5) / 360) * 3, x0, support: 300 }));
    const est = estimateFromLines(many, 720, 480);
    expect(est.keystoneEdgeDeg).toBeCloseTo(3, 1);
    expect(Math.abs(est.rollDeg)).toBeLessThan(0.05);
  });

  test("decideCorrection: caps and thresholds", () => {
    const base = { lines: new Array(6).fill({ thetaDeg: 0, x0: 0, support: 300 }), inliers: 6, rmsDeg: 0.2, confidence: 0.9, analysisWidth: 720, analysisHeight: 480, keystonePerPx: 0, keystoneEdgeDeg: 0 };
    expect(decideCorrection({ ...base, rollDeg: 0.1 }, 2000).reason).toBe("below_threshold");
    expect(decideCorrection({ ...base, rollDeg: 2 }, 2000).reason).toBe("ok");
    expect(decideCorrection({ ...base, rollDeg: 4.5 }, 2000).reason).toBe("over_cap");
    expect(decideCorrection({ ...base, rollDeg: 2, keystoneEdgeDeg: 5 }, 2000).reason).toBe("over_cap");
    expect(decideCorrection({ ...base, rollDeg: 2, confidence: 0.2 }, 2000).reason).toBe("low_confidence");
    expect(decideCorrection({ ...base, rollDeg: 2, inliers: 2 }, 2000).reason).toBe("low_confidence");
    // small keystone is ignored (roll only), large keystone is applied
    expect(decideCorrection({ ...base, rollDeg: 2, keystoneEdgeDeg: 0.5, keystonePerPx: 0.5 / 360 }, 2000).correction!.keystoneEdgeDeg).toBe(0);
    expect(decideCorrection({ ...base, rollDeg: 2, keystoneEdgeDeg: 2, keystonePerPx: 2 / 360 }, 2000).correction!.keystoneEdgeDeg).toBe(2);
  });

  test("inverseMap: identity at zero, centre is fixed, rotation moves a corner", () => {
    const id = { rollDeg: 0, keystoneRadPerPx: 0, keystoneEdgeDeg: 0 };
    expect(inverseMap(id, 100, 80, 10, 20)).toEqual([10, 20]);
    const c = { rollDeg: 3, keystoneRadPerPx: 0, keystoneEdgeDeg: 0 };
    const [cx, cy] = inverseMap(c, 101, 81, 50, 40);
    expect(cx).toBeCloseTo(50, 6);
    expect(cy).toBeCloseTo(40, 6);
    const [x, y] = inverseMap(c, 101, 81, 0, 0);
    expect(x).not.toBeCloseTo(0, 1);
    expect(y).not.toBeCloseTo(0, 1);
  });

  test("cropKeep: 1 for identity, ~0.917 for 4° on 4:3, and the warp output has that size", () => {
    expect(cropKeep({ rollDeg: 0, keystoneRadPerPx: 0, keystoneEdgeDeg: 0 }, 400, 300)).toBe(1);
    const keep = cropKeep({ rollDeg: 4, keystoneRadPerPx: 0, keystoneEdgeDeg: 0 }, 400, 300);
    expect(keep).toBeGreaterThan(0.9);
    expect(keep).toBeLessThan(0.93);
    const src = new Uint8Array(400 * 300 * 3).fill(200);
    const out = warpRgb(src, 400, 300, { rollDeg: 4, keystoneRadPerPx: 0, keystoneEdgeDeg: 0 }, keep);
    expect(out.width).toBe(Math.round(400 * keep));
    expect(out.height).toBe(Math.round(300 * keep));
    // flat input stays flat: no sampling outside the image, no black wedges
    expect(out.data.every((v) => v === 200)).toBe(true);
  });
});

// Checker r1 MED-1: phone JPEGs carry EXIF orientation; metadata() reports the
// pre-rotation size, so orientations 5-8 used to warp with a swapped stride.
describe("straighten: EXIF orientation 1-8 is honoured (no scrambling)", () => {
  // Stored-pixel transform that makes `sharp(stored).withMetadata({orientation:n}).rotate()` show the display image.
  const storeFor: Record<number, (s: Sharp) => Sharp> = {
    1: (s) => s,
    2: (s) => s.flop(),
    3: (s) => s.rotate(180),
    4: (s) => s.flip(),
    5: (s) => s.rotate(90).flip(),
    6: (s) => s.rotate(270),
    7: (s) => s.rotate(90).flop(),
    8: (s) => s.rotate(90),
  };

  async function meanAbsDiff(a: Buffer, b: Buffer): Promise<number> {
    const ra = await sharp(a).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const rb = await sharp(b).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(rb.info.width).toBe(ra.info.width);
    expect(rb.info.height).toBe(ra.info.height);
    let d = 0;
    for (let i = 0; i < ra.data.length; i++) d += Math.abs(ra.data[i]! - rb.data[i]!);
    return d / ra.data.length;
  }

  for (const [w, h] of [[1200, 900], [900, 1200]] as const) {
    test(`${w}x${h} display, tilted 2.5°: every orientation matches the upright result`, async () => {
      const display = await rotated(await roomImage(w, h), 2.5);
      const ref = await straightenImage(display, { mode: "roll" });
      expect(ref.info.applied).toBe(true);
      for (let n = 1; n <= 8; n++) {
        const stored = await storeFor[n]!(sharp(display)).jpeg({ quality: 95 }).toBuffer();
        const tagged = await sharp(stored).withMetadata({ orientation: n }).jpeg({ quality: 95 }).toBuffer();
        // sanity: the fixture really displays as `display`
        expect(await meanAbsDiff(await sharp(tagged).rotate().jpeg().toBuffer(), display)).toBeLessThan(6);
        const res = await straightenImage(tagged, { mode: "roll" });
        expect({ n, applied: res.info.applied }).toEqual({ n, applied: true });
        // the estimate sees re-encoded pixels, so allow a 1-2 px difference in the crop
        expect({ n, dw: Math.abs(res.info.width - ref.info.width) <= 2, dh: Math.abs(res.info.height - ref.info.height) <= 2 }).toEqual({ n, dw: true, dh: true });
        const resized = await sharp(res.buf).resize(ref.info.width, ref.info.height, { fit: "fill" }).jpeg().toBuffer();
        const diff = await meanAbsDiff(resized, ref.buf);
        expect({ n, scrambled: diff > 8 }).toEqual({ n, scrambled: false });
        // output carries no stale orientation tag
        expect((await sharp(res.buf).metadata()).orientation ?? 1).toBe(1);
      }
    });
  }
});
