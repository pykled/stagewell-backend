import { describe, expect, test } from "bun:test";
import { auditEnv, describeSecrets, SECRET_ENV_NAMES } from "./env";

const FAKE_AIZA = "AIza" + "U".repeat(35);
const FAKE_AQ = "AQ." + "v".repeat(44);

describe("env startup self-check", () => {
  test("clean environment yields no findings", () => {
    expect(auditEnv({ GEMINI_API_KEY: FAKE_AIZA, BACKEND_URL: "https://api.example", NODE_ENV: "production", PATH: "/usr/bin:/bin" })).toEqual([]);
    expect(auditEnv({ GEMINI_API_KEY: FAKE_AQ })).toEqual([]);
  });

  test("a secret value inside a non-secret variable is reported by name, never by value", () => {
    const f = auditEnv({ GEMINI_API_KEY: FAKE_AIZA, BACKEND_URL: `https://api.example/?key=${FAKE_AIZA}` });
    expect(f).toEqual([{ variable: "BACKEND_URL", problem: "contains_secret_value", secret: "GEMINI_API_KEY" }]);
    expect(JSON.stringify(f)).not.toContain(FAKE_AIZA);
  });

  test("key-shaped content in an unrelated variable is flagged", () => {
    const f = auditEnv({ SOME_URL: `https://x/?token=${FAKE_AQ}` });
    expect(f).toEqual([{ variable: "SOME_URL", problem: "secret_shaped_value" }]);
  });

  test("an odd-looking GEMINI_API_KEY is flagged (paste error / wrong field)", () => {
    expect(auditEnv({ GEMINI_API_KEY: "not-a-google-key" })).toEqual([{ variable: "GEMINI_API_KEY", problem: "unexpected_key_shape" }]);
  });

  test("describeSecrets prints names, lengths and fingerprints only", () => {
    const lines = describeSecrets({ GEMINI_API_KEY: FAKE_AIZA });
    expect(lines).toHaveLength(SECRET_ENV_NAMES.length);
    const g = lines.find((l) => l.startsWith("GEMINI_API_KEY"))!;
    expect(g).toMatch(/^GEMINI_API_KEY: set len=39 fp=[0-9a-f]{8}$/);
    expect(lines.join("\n")).not.toContain(FAKE_AIZA);
    expect(lines.find((l) => l.startsWith("DISCORD_BOT_TOKEN"))).toBe("DISCORD_BOT_TOKEN: unset");
  });
});
