/**
 * Dev harness: render watermark samples for visual review (never run against live data).
 *
 *   bun scripts/dev/watermark-sample.ts <module> <input image> <out.jpg> [--app-overlay]
 *
 * <module> is a path to a watermark module exporting `watermarkJpeg` (the current
 * src/lib/watermark.ts, or a copy of an older revision for a before/after pair).
 * --app-overlay additionally paints the 1.0.18 on-device badge (15 % width, 20 px
 * padding, alpha 0.85, bottom-left) on top, to show what an un-updated app displays.
 */
import sharp from "sharp";
import { resolve } from "node:path";

const [modPath, input, output, ...flags] = process.argv.slice(2);
if (!modPath || !input || !output) {
  console.error("usage: bun scripts/dev/watermark-sample.ts <module> <input> <out.jpg> [--app-overlay]");
  process.exit(2);
}
const mod = (await import(resolve(modPath))) as { watermarkJpeg: (b: Uint8Array) => Promise<Uint8Array | null> };
const src = new Uint8Array(await Bun.file(input).arrayBuffer());
const t0 = Date.now();
const marked = await mod.watermarkJpeg(src);
if (!marked) {
  console.error("watermarkJpeg returned null");
  process.exit(1);
}
let out: Buffer = Buffer.from(marked);
if (flags.includes("--app-overlay")) {
  const meta = await sharp(out).metadata();
  const w = meta.width!;
  const h = meta.height!;
  const logo = sharp(new URL("../../public/stagewell-watermark.png", import.meta.url).pathname);
  const lw = Math.round(w * 0.15);
  const lmeta = await logo.clone().resize({ width: lw }).metadata();
  const lh = lmeta.height ?? Math.round((lw * 55) / 150);
  const badge = await logo.resize({ width: lw }).ensureAlpha().linear([1, 1, 1, 0.85], [0, 0, 0, 0]).png().toBuffer();
  out = await sharp(out).composite([{ input: badge, left: 20, top: h - lh - 20, blend: "over" }]).jpeg({ quality: 90 }).toBuffer();
}
await Bun.write(output, out);
const m = await sharp(out).metadata();
console.log(`${output}: ${m.width}x${m.height} ${out.byteLength} bytes in ${Date.now() - t0} ms`);
