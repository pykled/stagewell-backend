/**
 * Dev only (round 3): read a raw generateContent JSON answer from stdin and
 * print what the production parser + thresholds make of it (no image data).
 */
import { parseJudgeAnswer, FAIL_MIN_CONFIDENCE } from "../../src/lib/structure-check";

const raw = await new Response(Bun.stdin.stream()).text();
let data: any;
try {
  data = JSON.parse(raw);
} catch {
  console.log(JSON.stringify({ error: "non_json", head: raw.slice(0, 200) }));
  process.exit(0);
}
if (data.error || data.detail) {
  console.log(JSON.stringify({ error: data.error ?? data.detail }).slice(0, 400));
  process.exit(0);
}
const text = data.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("") ?? "";
const parsed = parseJudgeAnswer(text);
const verdict = !parsed ? "unknown(unparseable)" : parsed.preserved ? "pass" : parsed.confidence < FAIL_MIN_CONFIDENCE ? "unknown(low_confidence)" : "fail";
let counts: Record<string, unknown> = {};
try {
  const o = JSON.parse(text);
  counts = Object.fromEntries(Object.entries(o).filter(([k]) => k !== "changes"));
} catch {}
console.log(JSON.stringify({ verdict, confidence: parsed?.confidence, changes: parsed?.changes, counts, usage: data.usageMetadata && { in: data.usageMetadata.promptTokenCount, out: data.usageMetadata.candidatesTokenCount, thoughts: data.usageMetadata.thoughtsTokenCount } }));
