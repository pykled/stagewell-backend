/**
 * Dev harness for lib/straighten.ts (never run against live data).
 *
 *   bun scripts/dev/straighten-sample.ts <input> <out.jpg> [--mode on|roll|off] [--synthetic-roll <deg>] [--synthetic-keystone <deg>]
 *
 * --synthetic-roll rotates the input by a KNOWN angle first (sharp, with a crop
 * so no empty corners leak in), then runs the estimator, so the printed
 * estimate can be checked against the truth. --synthetic-keystone applies a
 * known vertical keystone with the module's own warp (inverse sign).
 */
import sharp from "sharp";
import { straightenImage, warpRgb, cropKeep, type Correction } from "../../src/lib/straighten";

const args = process.argv.slice(2);
const [input, output] = args;
if (!input || !output) {
  console.error("usage: bun scripts/dev/straighten-sample.ts <input> <out.jpg> [--mode on|roll|off] [--synthetic-roll deg] [--synthetic-keystone deg]");
  process.exit(2);
}
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const mode = (opt("--mode") ?? "on") as "on" | "roll" | "off";
const synthRoll = Number(opt("--synthetic-roll") ?? 0);
const synthKeystone = Number(opt("--synthetic-keystone") ?? 0);
const limits = opt("--limits") ? JSON.parse(opt("--limits")!) : undefined;

let buf = Buffer.from(await Bun.file(input).arrayBuffer());
if (synthRoll || synthKeystone) {
  const img = sharp(buf).rotate();
  const { data, info } = await img.removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  // Apply the DISTORTION: inverse of a correction of (-roll, -keystone).
  const c: Correction = { rollDeg: -synthRoll, keystoneRadPerPx: (-synthKeystone * Math.PI) / 180 / (info.width / 2), keystoneEdgeDeg: -synthKeystone };
  const keep = cropKeep(c, info.width, info.height);
  const w = warpRgb(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), info.width, info.height, c, keep);
  buf = await sharp(Buffer.from(w.data.buffer, w.data.byteOffset, w.data.byteLength), { raw: { width: w.width, height: w.height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
  await Bun.write(output.replace(/\.jpe?g$/i, "") + "-distorted.jpg", buf);
  console.log(`synthetic: roll=${synthRoll} keystone=${synthKeystone} -> ${w.width}x${w.height}`);
}
const res = await straightenImage(buf, { mode, limits });
await Bun.write(output, res.buf);
console.log(JSON.stringify(res.info));
