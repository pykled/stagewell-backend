import { z } from "zod";
import { containsSecret, fingerprint, installConsoleRedaction, registerSecret } from "./lib/redact";

/**
 * Environment variable schema using Zod
 * This ensures all required environment variables are present and valid.
 *
 * Tuning variables use `.catch(default)` so a typo in Railway can never take
 * the whole service (and the RevenueCat webhook) down.
 *
 * Secret handling (sec/gemini-key-hardening):
 *   - console.* is wrapped with redaction BEFORE the first log line, so no env
 *     value, bearer token, key-shaped string or webhook URL can reach stdout.
 *   - Secrets are only ever printed as `name len=N fp=<sha256[0:8]>`.
 *   - `auditEnv()` flags a secret value that shows up inside a non-secret
 *     variable (e.g. a key pasted into BACKEND_URL) at startup.
 */
const envSchema = z.object({
  // Server Configuration
  PORT: z.string().optional().default("3000"),
  NODE_ENV: z.string().optional(),
  BACKEND_URL: z.url("BACKEND_URL must be a valid URL").default("http://localhost:3000"),

  // Supabase — service-role access for the webhook handler and the staging proxy.
  // Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Railway environment variables.
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  // RevenueCat webhook secret — must match the value configured in the RC dashboard
  // under Project Settings → Webhooks → Authorization header.
  REVENUECAT_WEBHOOK_SECRET: z.string().optional(),
  /** "true" lets SANDBOX events change profiles/credits; otherwise they are only recorded. */
  REVENUECAT_PROCESS_SANDBOX: z.string().optional(),
  /** Comma list: Supabase uuids, exact emails, or local+*@domain. Their SANDBOX events are processed (TestFlight QA). */
  REVENUECAT_SANDBOX_TESTERS: z.string().optional(),

  // Google Gemini — server-side image generation for POST /api/stage.
  // The key must never be shipped in the app bundle again, and travels ONLY in
  // the x-goog-api-key header (never a query string) — see lib/gemini.ts.
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).catch("gemini-3.1-flash-image-preview"),
  /** Per-attempt timeout (headers + body). */
  GEMINI_TIMEOUT_MS: z.string().regex(/^\d+$/).catch("90000"),
  /** Overall budget across retries; must stay below the app's 150 s client timeout. */
  STAGE_TOTAL_DEADLINE_MS: z.string().regex(/^\d+$/).catch("130000"),
  /** Output size requested for paid plans ("1K" | "2K"). Free is always 1K. 4K is deliberately not allowed. */
  GEMINI_PAID_IMAGE_SIZE: z.enum(["1K", "2K"]).catch("2K"),
  /** Max HTTP attempts per staging request (1–3). Was 3; 2 halves worst-case amplification. */
  GEMINI_MAX_ATTEMPTS: z.string().regex(/^[1-3]$/).catch("2"),

  // 2026-12-17 staging quality (lib/straighten.ts, lib/structure-check.ts)
  /**
   * Deterministic pre-staging straightening of the source photo: "roll" = rotation
   * only (default; robust to ~0.4°), "on" = rotation + vertical keystone, "off".
   * Never generative; capped at a few degrees and skipped when the evidence is weak.
   */
  STAGE_STRAIGHTEN: z.enum(["on", "roll", "off"]).catch("roll"),
  /** After a generation, ask a cheap vision model whether the building/camera changed. */
  STAGE_STRUCTURE_CHECK: z.enum(["on", "off"]).catch("on"),
  /** Regenerate once (with the judge's findings in the prompt) when the check fails. */
  STAGE_STRUCTURE_RETRY: z.enum(["0", "1"]).catch("1"),
  /**
   * Vision model for the structure check (same key, text-only output). Unset → JUDGE_MODEL_DEFAULT
   * (gemini-3.5-flash-lite, round 4) with GEMINI_MODEL as the fallback on a 404 / model-not-found
   * or a 400 that survives the prompt-mode retry. Set it to GEMINI_MODEL to use only the image model.
   */
  GEMINI_JUDGE_MODEL: z.string().min(1).optional().catch(undefined),

  // Gemini spend guard (lib/gemini-guard.ts). Counters reset at 00:00 UTC.
  /** Successful generations per day. Failed / refunded attempts do not count here (Checker MED-1). */
  GEMINI_DAILY_REQUEST_CEILING: z.string().regex(/^\d+$/).catch("400"),
  /** Every HTTP attempt (success or failure) per day; the hard backstop above the request ceiling. */
  GEMINI_DAILY_ATTEMPT_CEILING: z.string().regex(/^\d+$/).catch("1000"),
  GEMINI_DAILY_COST_CEILING_USD: z.string().regex(/^\d+(\.\d+)?$/).catch("25"),
  /** Published list price per generated image (Google Cloud pricing page, Oct 2026). */
  GEMINI_COST_USD_1K: z.string().regex(/^\d+(\.\d+)?$/).catch("0.067"),
  GEMINI_COST_USD_2K: z.string().regex(/^\d+(\.\d+)?$/).catch("0.101"),
  /** Consecutive 402/403/429 responses that open the circuit breaker. */
  GEMINI_BREAKER_THRESHOLD: z.string().regex(/^\d+$/).catch("3"),
  /** Breaker cooldown after 429s (ms). */
  GEMINI_BREAKER_COOLDOWN_MS: z.string().regex(/^\d+$/).catch("600000"),
  /** Breaker cooldown after 402/403 — billing or suspended key (ms). */
  GEMINI_BREAKER_BILLING_COOLDOWN_MS: z.string().regex(/^\d+$/).catch("21600000"),

  // Staging proxy rate limits
  /** Per-user generations per hour. 60 = the pre-hardening default; replays and 409s are not counted (Checker MED-2). */
  STAGE_RATE_LIMIT_PER_HOUR: z.string().regex(/^\d+$/).catch("60"),
  STAGE_MAX_INFLIGHT_PER_USER: z.string().regex(/^\d+$/).catch("2"),
  /** Replayed request_ids per user per hour that get their hourly slot back; beyond this replays count like generations (Checker LOW-C). */
  STAGE_REPLAY_LIMIT_PER_HOUR: z.string().regex(/^\d+$/).catch("120"),
  STAGE_RATE_LIMIT_PER_IP_PER_MINUTE: z.string().regex(/^\d+$/).catch("20"),
  STAGE_RATE_LIMIT_PER_IP_PER_HOUR: z.string().regex(/^\d+$/).catch("120"),
  /** Unauthenticated / rejected-token attempts per IP per minute before 429. */
  STAGE_UNAUTH_PER_IP_PER_MINUTE: z.string().regex(/^\d+$/).catch("30"),
  /**
   * Which proxy header names the client for per-IP limits (Checker MED-A):
   * "xff-first" (default; first hop of X-Forwarded-For, what Railway's edge
   * sets), "x-real-ip", or "fastly-client-ip". Verify on Railway with the
   * hourly `[ClientIP] report` log line before changing it.
   */
  TRUST_IP_HEADER: z.enum(["xff-first", "x-real-ip", "fastly-client-ip"]).catch("xff-first"),
  /**
   * Abuse-shaped refunded attempts (content block, input-shaped Google 400) per
   * rolling 24 h before /api/stage answers 429 (Checker MED-1). `no_image`,
   * outages, timeouts and key/model/quota 400s are never counted (Checker MED-B).
   *   PER_USER       free plans
   *   PER_PAID_USER  paid plans: much higher, they pay per credit anyway
   *   PER_IP         free plans only; advisory (log) for paid users, since
   *                  carrier NAT / iCloud Private Relay share one egress (LOW-A)
   */
  STAGE_MAX_REFUNDED_PER_USER_PER_DAY: z.string().regex(/^\d+$/).catch("10"),
  STAGE_MAX_REFUNDED_PER_PAID_USER_PER_DAY: z.string().regex(/^\d+$/).catch("100"),
  STAGE_MAX_REFUNDED_PER_IP_PER_DAY: z.string().regex(/^\d+$/).catch("100"),
  /** Upload limits. Phone photos are 2–6 MB / ≤ 12 MP; anything bigger is not a room photo. */
  STAGE_MAX_IMAGE_MB: z.string().regex(/^\d+$/).catch("10"),
  STAGE_MAX_IMAGE_PIXELS: z.string().regex(/^\d+$/).catch("25000000"),
  STAGE_MAX_IMAGE_SIDE: z.string().regex(/^\d+$/).catch("8000"),
  /** Bucket where finished generations are kept so a replayed request_id can be served without regenerating. */
  STAGE_OUTPUT_BUCKET: z.string().min(1).catch("stagewell"),

  // Smartlead reply webhook → #stagewell ping. Webhook URL preferred; bot token is the fallback.
  DISCORD_WEBHOOK_URL: z.string().url().optional().catch(undefined),
  /** Operator alerts (guard trips). Falls back to DISCORD_WEBHOOK_URL. */
  DISCORD_ALERT_WEBHOOK_URL: z.string().url().optional().catch(undefined),
  DISCORD_BOT_TOKEN: z.string().optional(),
  DISCORD_STAGEWELL_CHANNEL_ID: z.string().regex(/^\d+$/).catch("1475367779896131797"),
  /** Smartlead must call /api/smartlead/reply?secret=<value>. Required in production. */
  SMARTLEAD_WEBHOOK_SECRET: z.string().optional(),

  // 1.0.20 subscription pricing (docs/SUBSCRIPTION_OFFER_STRATEGY_2026-12-14.md §4.4)
  /** Railway cron → POST /api/cron/* must send this in `x-cron-secret` (or Authorization). Required in production. */
  CRON_SECRET: z.string().optional(),
  /** Resend API key for the §17602 pre-renewal notice. Unset → notices are queued, never sent. */
  RESEND_API_KEY: z.string().optional(),
  /** Verified sender for Resend, e.g. "Stagewell <hello@…>". Unset → notices are queued. */
  NOTICE_FROM_EMAIL: z.string().min(3).optional(),
  /**
   * Gemini token prices (USD per million tokens) for the model in GEMINI_MODEL, from the
   * Google pricing page. Both set → generations.cost_cents comes from usageMetadata;
   * either unset → the per-image GEMINI_COST_USD_* estimate (token counts still recorded).
   */
  GEMINI_PRICE_INPUT_USD_PER_M: z.string().regex(/^\d+(\.\d+)?$/).optional().catch(undefined),
  GEMINI_PRICE_OUTPUT_USD_PER_M: z.string().regex(/^\d+(\.\d+)?$/).optional().catch(undefined),
  /**
   * Token prices (USD per million) for the structure judge (STAGE_JUDGE_MODEL). Unset →
   * the image model's text-token list price in routes/stage.ts (JUDGE_PRICES_DEFAULT).
   */
  STAGE_JUDGE_PRICE_INPUT_USD_PER_M: z.string().regex(/^\d+(\.\d+)?$/).optional().catch(undefined),
  STAGE_JUDGE_PRICE_OUTPUT_USD_PER_M: z.string().regex(/^\d+(\.\d+)?$/).optional().catch(undefined),
});

export type Env = z.infer<typeof envSchema>;

/** Variables whose values must never be printed. */
export const SECRET_ENV_NAMES = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "REVENUECAT_WEBHOOK_SECRET",
  "GEMINI_API_KEY",
  "DISCORD_WEBHOOK_URL",
  "DISCORD_ALERT_WEBHOOK_URL",
  "DISCORD_BOT_TOKEN",
  "SMARTLEAD_WEBHOOK_SECRET",
  "CRON_SECRET",
  "RESEND_API_KEY",
] as const;

export interface EnvAuditFinding {
  variable: string;
  problem: "contains_secret_value" | "secret_shaped_value" | "unexpected_key_shape";
  /** Name of the secret involved, never its value. */
  secret?: string;
}

/**
 * Pure check over a raw environment map. Returns findings without printing any
 * value. A non-secret variable that contains a secret value (copy-paste
 * accidents like `BACKEND_URL=https://…?key=AIza…`) is the classic way a key
 * ends up in logs, health output or error messages.
 */
export function auditEnv(raw: Record<string, string | undefined>): EnvAuditFinding[] {
  const findings: EnvAuditFinding[] = [];
  const secretSet = new Set<string>(SECRET_ENV_NAMES);
  const secrets: Array<{ name: string; value: string }> = [];
  for (const name of SECRET_ENV_NAMES) {
    const value = raw[name];
    if (typeof value === "string" && value.trim().length >= 8) secrets.push({ name, value });
  }

  for (const [variable, value] of Object.entries(raw)) {
    if (typeof value !== "string" || secretSet.has(variable)) continue;
    for (const s of secrets) {
      if (value.includes(s.value)) findings.push({ variable, problem: "contains_secret_value", secret: s.name });
    }
    if (containsSecret(value) && !findings.some((f) => f.variable === variable)) {
      findings.push({ variable, problem: "secret_shaped_value" });
    }
  }

  const gk = raw.GEMINI_API_KEY;
  if (typeof gk === "string" && gk.length > 0 && !/^AIza[0-9A-Za-z_-]{35}$/.test(gk) && !/^AQ\.[0-9A-Za-z_-]{20,}$/.test(gk)) {
    findings.push({ variable: "GEMINI_API_KEY", problem: "unexpected_key_shape" });
  }
  return findings;
}

/** One line per secret: set/unset, length and fingerprint. Never the value. */
export function describeSecrets(raw: Record<string, string | undefined>): string[] {
  return SECRET_ENV_NAMES.map((name) => {
    const v = raw[name];
    return v ? `${name}: set len=${v.length} fp=${fingerprint(v)}` : `${name}: unset`;
  });
}

/**
 * Validate and parse environment variables
 */
function validateEnv() {
  // 1. Make every later console line safe, then register the secrets we know about.
  installConsoleRedaction();
  for (const name of SECRET_ENV_NAMES) registerSecret(name, process.env[name]);

  try {
    const parsed = envSchema.parse(process.env);
    console.log("✅ Environment variables validated successfully");
    for (const line of describeSecrets(process.env)) console.log(`   ${line}`);

    // 2. Startup self-check: a secret inside a non-secret variable is a leak waiting to happen.
    for (const f of auditEnv(process.env)) {
      console.error(`⚠️  env self-check: ${f.variable} ${f.problem}${f.secret ? ` (${f.secret})` : ""}`);
    }

    if (parsed.NODE_ENV === "production") {
      const missing = (["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "REVENUECAT_WEBHOOK_SECRET", "GEMINI_API_KEY", "SMARTLEAD_WEBHOOK_SECRET"] as const)
        .filter((k) => !parsed[k]);
      if (missing.length > 0) {
        // Loud warning rather than exit: a missing key must not take the whole
        // service (and the RevenueCat webhook) down. Affected routes return 503.
        console.error(`⚠️  Missing production env vars: ${missing.join(", ")}`);
      }
      if (!parsed.DISCORD_ALERT_WEBHOOK_URL && !parsed.DISCORD_WEBHOOK_URL) {
        console.error("⚠️  No DISCORD_ALERT_WEBHOOK_URL / DISCORD_WEBHOOK_URL: Gemini guard trips will only be logged");
      }
    }
    return parsed;
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error("❌ Environment variable validation failed:");
      error.issues.forEach((err) => {
        console.error(`  - ${err.path.join(".")}: ${err.message}`);
      });
      console.error("\nPlease check your .env file and ensure all required variables are set.");
      process.exit(1);
    }
    throw error;
  }
}

/**
 * Validated and typed environment variables
 */
export const env = validateEnv();

/**
 * Extend process.env with our environment variables
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace NodeJS {
    // eslint-disable-next-line import/namespace
    interface ProcessEnv extends z.infer<typeof envSchema> {}
  }
}
