/**
 * Dev only (round 3): write the exact structure-judge request body for a
 * before/after pair, using the production shrink + body builder, so it can be
 * sent through a relay when the production key is sealed.
 *   bun scripts/dev/judge-body.ts <before> <after> <out.json> [--declutter] [--prompt]
 * --prompt writes the JSON-in-prompt body (image models, and the 400 retry).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { buildJudgeBody, defaultShrink } from "../../src/lib/structure-check";

const [before, after, out] = process.argv.slice(2);
if (!before || !after || !out) {
  console.error("usage: bun scripts/dev/judge-body.ts <before> <after> <out.json> [--declutter] [--prompt]");
  process.exit(2);
}
const declutter = process.argv.includes("--declutter");
const mode = process.argv.includes("--prompt") ? "prompt" : "schema";
const load = (p: string) => defaultShrink(readFileSync(p).toString("base64"), "image/jpeg");
const [b, a] = await Promise.all([load(before), load(after)]);
writeFileSync(out, buildJudgeBody(declutter, b, a, mode));
console.log(JSON.stringify({ out, declutter, mode, beforeKB: Math.round((b.base64.length * 3) / 4 / 1024), afterKB: Math.round((a.base64.length * 3) / 4 / 1024) }));
