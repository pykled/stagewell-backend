/**
 * Dev harness: write the exact Gemini request body the backend would send for a
 * staging request (new prompt), so it can be replayed through a metered relay
 * for before/after checks without a local API key.
 *
 *   bun scripts/dev/build-gemini-body.ts <input image> <out.json> <room_type> <style> [--declutter] [--feedback "<text>"] [--size 1K|2K]
 */
import { buildStagingPrompt, type RoomType, type RoomStyle } from "../../src/lib/gemini";

const args = process.argv.slice(2);
const [input, out, roomType, style] = args;
if (!input || !out || !roomType || !style) {
  console.error("usage: <input> <out.json> <room_type> <style> [--declutter] [--feedback text] [--size 1K|2K]");
  process.exit(2);
}
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const declutterOnly = args.includes("--declutter");
const size = opt("--size") ?? "1K";
const bytes = Buffer.from(await Bun.file(input).arrayBuffer());
const mime = bytes[0] === 0x89 ? "image/png" : "image/jpeg";
const prompt = buildStagingPrompt(roomType as RoomType, style as RoomStyle, { declutterOnly, feedback: opt("--feedback") });
const body = {
  contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: mime, data: bytes.toString("base64") } }] }],
  generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...(size !== "1K" ? { imageConfig: { imageSize: size } } : {}) },
};
await Bun.write(out, JSON.stringify(body));
console.log(`${out}: prompt ${prompt.length} chars, image ${bytes.length} bytes (${mime}), size ${size}`);
