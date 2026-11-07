/**
 * scripts/rc-claim-backfill.mjs — Checker r1 LOW-1 / LOW-2 guards.
 * The script is dry-run only; these tests never reach the network: a bad --id exits 2 before
 * secrets are read, and a well-formed id with no credentials fails on the missing PAT before
 * the first SQL call.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ANON_ID_RE, assertReadOnly, fpId, isAnonId, maskId, validateOnlyIds } from "../scripts/rc-claim-backfill.mjs";

const SCRIPT = join(import.meta.dir, "../scripts/rc-claim-backfill.mjs");
const ANON = "$RCAnonymousID:2a6059a728004b34ae2ff93c848137df";
const UUID = "2b86f63d-1111-4222-8333-444444444444";

function run(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8", timeout: 20_000,
    // Point every secret source at nothing so the run can never authenticate anywhere.
    env: { ...process.env, CREDENTIALS_FILE: "/dev/null", STAGEWELL_ROOT: "/nonexistent", SUPABASE_ACCESS_TOKEN: "", RC_PUBLIC_KEY: "", RC_SECRET_KEY: "", RC_PROJECT_ID: "" },
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("id validation (LOW-2: a typo must never reach RevenueCat)", () => {
  test("only $RCAnonymousID:<32 lowercase hex> is accepted", () => {
    expect(isAnonId(ANON)).toBe(true);
    for (const bad of [
      "$RCAnonymousID:2a6059a728004b34ae2ff93c848137d",       // 31 hex
      "$RCAnonymousID:2a6059a728004b34ae2ff93c848137dff",     // 33 hex
      "$RCAnonymousID:2A6059A728004B34AE2FF93C848137DF",      // uppercase
      "RCAnonymousID:2a6059a728004b34ae2ff93c848137df",       // missing $
      "$RCAnonymousID:2a6059a728004b34ae2ff93c848137dg",      // non-hex
      " $RCAnonymousID:2a6059a728004b34ae2ff93c848137df",     // whitespace
      "$RCAnonymousID:2a6059a728004b34ae2ff93c848137df;",     // trailing char
      UUID, "", "undefined",
    ]) expect(isAnonId(bad)).toBe(false);
    expect(ANON_ID_RE.source).toBe("^\\$RCAnonymousID:[0-9a-f]{32}$");
  });

  test("validateOnlyIds throws exit code 2 and masks the offending value", () => {
    expect(() => validateOnlyIds([ANON])).not.toThrow();
    let err: any = null;
    try { validateOnlyIds([ANON, "$RCAnonymousID:typo"]); } catch (e) { err = e; }
    expect(err?.exitCode).toBe(2);
    expect(err.message).toContain("invalid --id (1)");
    expect(err.message).not.toContain("typo");
  });

  test("the CLI exits 2 on a bad --id before reading secrets or calling anything", () => {
    const r = run(["--id", "$RCAnonymousID:2a6059a728004b34ae2ff93c848137d"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("invalid --id");
    expect(r.out).toContain("Nothing was read or sent");
    expect(r.out).not.toContain("2a6059a728004b34ae2ff93c848137d");
    expect(r.out).not.toContain("Supabase PAT"); // never got as far as loading secrets
  });

  test("a well-formed --id with no credentials stops at the missing PAT (no SQL, no RC call)", () => {
    const r = run(["--id", ANON]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("Supabase PAT");
    expect(r.out).not.toContain("2a6059a728004b34ae2ff93c848137df");
  });
});

describe("masking (LOW-1: full ids never appear in any output)", () => {
  test("maskId shows 8 chars + sha256 prefix for anonymous ids, 8 chars for UUIDs", () => {
    expect(maskId(ANON)).toBe("$RCAnonymousID:2a6059a7… (anon:11748f729b)");
    expect(maskId(UUID)).toBe("2b86f63d… (uuid)");
    expect(maskId("something-else")).toMatch(/^anon:[0-9a-f]{10}$/);
    expect(maskId(null)).toBeNull();
    expect(maskId(ANON)).not.toContain("28004b34ae2ff93c848137df");
  });

  test("fpId matches the webhook route's fp()", () => {
    expect(fpId(ANON)).toBe("anon:11748f729b");
    expect(fpId(UUID)).toBe("uuid:2b86f63d");
  });
});

describe("read-only SQL guard", () => {
  test("accepts a single SELECT/WITH, refuses everything else", () => {
    expect(assertReadOnly("select 1")).toBe("select 1");
    expect(assertReadOnly("WITH x AS (select 1) select * from x;")).toContain("WITH x");
    for (const bad of [
      "update public.profiles set plan='free'",
      "select 1; delete from public.profiles",
      "select * from public.profiles where plan = 'x'; drop table t",
      "with x as (delete from public.profiles returning *) select * from x",
      "insert into public.subscription_claims values ('a','b')",
    ]) expect(() => assertReadOnly(bad)).toThrow();
    // Write keywords inside string literals are fine: they are stripped before the check.
    expect(assertReadOnly("select 1 where 'update' = 'update'")).toBeTruthy();
  });
});
