import { describe, expect, test, afterEach } from "bun:test";
import {
  redact,
  registerSecret,
  clearRegisteredSecrets,
  containsSecret,
  fingerprint,
  installConsoleRedaction,
  uninstallConsoleRedaction,
  REDACTED,
} from "./lib/redact";

// Synthetic, never-valid key shapes.
const FAKE_AIZA = "AIza" + "S".repeat(35);
const FAKE_AQ = "AQ." + "x".repeat(40);
const FAKE_JWT = "eyJ" + "a".repeat(20) + "." + "b".repeat(30) + "." + "c".repeat(30);
const FAKE_SBP = "sbp_" + "0".repeat(40);
const FAKE_HOOK = "https://discord.com/api/webhooks/123456789012345678/" + "T".repeat(60);

describe("redact()", () => {
  afterEach(() => clearRegisteredSecrets());

  test("scrubs Google key shapes", () => {
    expect(redact(`key is ${FAKE_AIZA} ok`)).toBe(`key is ${REDACTED} ok`);
    expect(redact(`key is ${FAKE_AQ} ok`)).toBe(`key is ${REDACTED} ok`);
  });

  test("scrubs JWTs, Supabase PATs and Discord webhook URLs", () => {
    expect(redact(FAKE_JWT)).toBe(REDACTED);
    expect(redact(FAKE_SBP)).toBe(REDACTED);
    expect(redact(`posting to ${FAKE_HOOK}`)).toBe(`posting to ${REDACTED}`);
  });

  test("scrubs key= query parameters and bearer tokens but keeps the prefix", () => {
    expect(redact("https://x.googleapis.com/v1?alt=json&key=abcdef123456")).toBe(`https://x.googleapis.com/v1?alt=json&key=${REDACTED}`);
    expect(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redact('"x-goog-api-key": "abcdefghij0123456789"')).toBe(`"x-goog-api-key": "${REDACTED}"`);
  });

  test("scrubs registered secret values wherever they appear, naming the variable", () => {
    registerSecret("REVENUECAT_WEBHOOK_SECRET", "plain-secret-value-123");
    expect(redact("hdr=plain-secret-value-123;")).toBe("hdr=[REDACTED:REVENUECAT_WEBHOOK_SECRET];");
    expect(redact({ a: "plain-secret-value-123" })).toBe('{"a":"[REDACTED:REVENUECAT_WEBHOOK_SECRET]"}');
  });

  test("ignores short registered values (would redact everything)", () => {
    registerSecret("X", "abc");
    expect(redact("abc def")).toBe("abc def");
  });

  test("redacts inside Error message and stack", () => {
    const err = new Error(`boom ${FAKE_AIZA}`);
    const out = redact(err);
    expect(out).toContain("boom [REDACTED]");
    expect(out).not.toContain(FAKE_AIZA);
  });

  test("containsSecret detects shapes and registered values", () => {
    expect(containsSecret("nothing here")).toBe(false);
    expect(containsSecret(`has ${FAKE_AQ}`)).toBe(true);
    registerSecret("S", "another-secret-value");
    expect(containsSecret("x another-secret-value y")).toBe(true);
  });

  test("fingerprint is stable, short and not the value", () => {
    const fp = fingerprint(FAKE_AIZA);
    expect(fp).toHaveLength(8);
    expect(fp).toBe(fingerprint(FAKE_AIZA));
    expect(FAKE_AIZA).not.toContain(fp);
  });
});

describe("installConsoleRedaction()", () => {
  afterEach(() => clearRegisteredSecrets());

  test("wrapped console.error never emits a registered secret or key shape", () => {
    // env.ts may already have installed the wrapper in this process: start from a clean console.
    uninstallConsoleRedaction();
    const lines: unknown[][] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => { lines.push(args); };
    try {
      installConsoleRedaction();
      registerSecret("GEMINI_API_KEY", FAKE_AQ);
      console.error(`failed with ${FAKE_AQ}`, new Error(`and ${FAKE_AIZA}`), { k: FAKE_AQ });
    } finally {
      uninstallConsoleRedaction(); // back to the capture
      console.error = orig;
      installConsoleRedaction(); // leave the process as env.ts configured it
    }
    const flat = JSON.stringify(lines);
    expect(flat).not.toContain(FAKE_AQ);
    expect(flat).not.toContain(FAKE_AIZA);
    expect(flat).toContain("[REDACTED:GEMINI_API_KEY]");
  });
});
