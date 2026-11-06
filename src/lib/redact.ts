/**
 * Secret redaction for logs and error messages.
 *
 * Two layers:
 *   1. Pattern-based: anything that looks like a Google API key (`AIza…`, `AQ.…`),
 *      a JWT, a Supabase PAT, a bearer token, a Discord webhook URL or a `key=`
 *      query parameter is replaced before it can reach stdout.
 *   2. Value-based: every secret the process knows about (registered from env at
 *      startup) is replaced wherever it appears, even inside URLs or JSON.
 *
 * `installConsoleRedaction()` wraps console.* once so no route has to remember.
 * Only fingerprints (first 8 hex of sha256) are ever printed for a secret.
 */
import { createHash } from "node:crypto";

export const REDACTED = "[REDACTED]";

/** Order matters: longer / more specific patterns first. */
const PATTERNS: RegExp[] = [
  // Discord webhook URL (id/token)
  /https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g,
  // JWT (three base64url segments)
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // Google API keys: classic and service-account-bound ("AQ.") forms
  /AIza[0-9A-Za-z_-]{35}/g,
  /AQ\.[0-9A-Za-z_-]{20,}/g,
  // Supabase personal access token / new-style keys
  /sbp_[A-Za-z0-9]{20,}/g,
  /sb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/g,
  // RevenueCat secret keys
  /sk_[A-Za-z0-9]{20,}/g,
  // `key=` / `api_key=` / `apikey=` query parameters and x-goog-api-key values
  /([?&](?:api_?key|key|apikey|access_token|token|secret)=)[^&\s"']+/gi,
  /(x-goog-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{8,}/gi,
  // Authorization bearer tokens
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
];

const registered = new Map<string, string>(); // value -> name

/** Remember a secret value so it is redacted wherever it appears. Short values are ignored. */
export function registerSecret(name: string, value: string | undefined | null): void {
  if (typeof value !== "string") return;
  const v = value.trim();
  if (v.length < 8) return;
  registered.set(v, name);
}

/** For tests. */
export function clearRegisteredSecrets(): void {
  registered.clear();
}

export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function redactString(input: string): string {
  let out = input;
  for (const [value, name] of registered) {
    if (out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
  }
  for (const re of PATTERNS) {
    out = out.replace(re, (m, prefix?: string) => (typeof prefix === "string" && m.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED));
  }
  return out;
}

/** Redact a value of any type into a string safe for logs. */
export function redact(input: unknown): string {
  if (typeof input === "string") return redactString(input);
  if (input instanceof Error) {
    const head = `${input.name}: ${input.message}`;
    const stack = input.stack && input.stack.startsWith(head) ? input.stack.slice(head.length) : input.stack ? `\n${input.stack}` : "";
    return redactString(`${head}${stack}`);
  }
  if (input === undefined) return "undefined";
  if (input === null) return "null";
  if (typeof input === "object") {
    try {
      return redactString(JSON.stringify(input));
    } catch {
      return redactString(String(input));
    }
  }
  return redactString(String(input));
}

/** True when the string still contains something secret-shaped or a registered value. */
export function containsSecret(input: string): boolean {
  for (const value of registered.keys()) if (input.includes(value)) return true;
  return PATTERNS.some((re) => {
    re.lastIndex = 0;
    const hit = re.test(input);
    re.lastIndex = 0;
    return hit;
  });
}

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
const METHODS: ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];
let installed = false;
const originals: Partial<Record<ConsoleMethod, (...args: unknown[]) => void>> = {};

/**
 * Wrap console.* so every argument is redacted before it is written. Idempotent.
 * Objects and errors are stringified (redacted) rather than passed through, since
 * Bun's inspector would otherwise print raw values.
 */
export function installConsoleRedaction(): void {
  if (installed) return;
  installed = true;
  for (const m of METHODS) {
    const orig = console[m].bind(console) as (...args: unknown[]) => void;
    originals[m] = orig;
    console[m] = (...args: unknown[]) => orig(...args.map((a) => (typeof a === "string" || a instanceof Error || (a && typeof a === "object") ? redact(a) : a)));
  }
}

/** For tests. */
export function uninstallConsoleRedaction(): void {
  if (!installed) return;
  for (const m of METHODS) {
    const orig = originals[m];
    if (orig) console[m] = orig as typeof console.log;
  }
  installed = false;
}
