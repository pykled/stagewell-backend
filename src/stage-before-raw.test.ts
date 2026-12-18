/**
 * Checker r1 MED-2 (decision 2026-12-17, Dillon's delegate): the stored `before`
 * is the RAW upload, byte for byte, so the AB 723 "unaltered original" stays
 * unaltered. The straightened copy is only the model input.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stagingSources } from "./routes/stage";

const raw = Buffer.from("raw-upload-bytes");
const straight = Buffer.from("straightened-bytes");

describe("MED-2: the stored before is the raw upload", () => {
  test("straightening applied: model gets the straightened copy, storage gets the raw bytes", () => {
    const s = stagingSources<string>(raw, "image/heic", { buf: straight, mimeType: "image/jpeg", info: { applied: true } });
    expect(s.model).toEqual({ buf: straight, mimeType: "image/jpeg" });
    expect(s.persistedBefore.buf.equals(raw)).toBe(true);
    expect(s.persistedBefore.mimeType).toBe("image/heic");
  });

  test("not applied: both are the raw upload", () => {
    const s = stagingSources<string>(raw, "image/png", { buf: raw, mimeType: null, info: { applied: false } });
    expect(s.model.buf).toBe(raw);
    expect(s.model.mimeType).toBe("image/png");
    expect(s.persistedBefore.buf).toBe(raw);
  });

  test("the route persists sources.persistedBefore (not the model input)", () => {
    const src = readFileSync(join(import.meta.dir, "routes/stage.ts"), "utf8");
    const call = src.slice(src.indexOf("await persistStagedImage(admin, {"), src.indexOf("await persistStagedImage(admin, {") + 600);
    expect(call).toContain("before: sources.persistedBefore");
    expect(call).not.toMatch(/before:\s*\{\s*buf:\s*srcBuf/);
  });
});
