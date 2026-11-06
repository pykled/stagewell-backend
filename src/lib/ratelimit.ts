/**
 * In-memory rate limiting primitives (single Railway instance).
 *
 *   SlidingWindowLimiter  — at most `max` events per key per `windowMs`; the key
 *                           map is capped at `maxKeys` (oldest keys evicted) so a
 *                           flood of distinct keys cannot grow memory without bound
 *   InflightLimiter       — at most `max` concurrent operations per key
 *   resolveClientIp()     — ONE trusted header source chosen by TRUST_IP_HEADER
 *                           (default xff-first), every value format-checked; an
 *                           unresolvable client gets a per-request key, never a
 *                           shared bucket (Checker MED-A)
 *   IpHeaderReporter      — once-an-hour, fingerprint-only line saying whether
 *                           X-Forwarded-For / X-Real-IP / Fastly-Client-Ip agree,
 *                           so the right TRUST_IP_HEADER can be verified on Railway
 */
import { randomBytes } from "node:crypto";
import { fingerprint } from "./redact";

/** Default cap on distinct keys per limiter; Railway's single instance has plenty of room for this. */
export const DEFAULT_MAX_KEYS = 20_000;

export class SlidingWindowLimiter {
  private readonly stamps = new Map<string, number[]>();
  constructor(
    public readonly max: number,
    public readonly windowMs: number,
    private readonly now: () => number = Date.now,
    public readonly maxKeys: number = DEFAULT_MAX_KEYS,
  ) {}

  /** Record one event for `key`; false when the key is over its limit. */
  take(key: string): boolean {
    const t = this.now();
    const existing = this.stamps.get(key);
    const list = (existing ?? []).filter((s) => t - s < this.windowMs);
    if (list.length >= this.max) {
      this.stamps.set(key, list);
      return false;
    }
    if (!existing) this.makeRoom();
    list.push(t);
    this.stamps.set(key, list);
    return true;
  }

  /**
   * Before inserting a new key: sweep idle keys, then if still at the cap evict
   * the oldest-inserted 10 % (Map iteration order is insertion order). Evicting
   * rather than refusing keeps new legitimate clients working during a flood
   * (Checker LOW-1).
   */
  private makeRoom(): void {
    if (this.stamps.size < this.maxKeys) return;
    this.sweep();
    if (this.stamps.size < this.maxKeys) return;
    const evict = Math.max(1, Math.ceil(this.maxKeys / 10));
    let n = 0;
    for (const k of this.stamps.keys()) {
      this.stamps.delete(k);
      if (++n >= evict) break;
    }
  }

  /**
   * Give back the most recent slot for `key`. Used when a request turned out
   * to be free (a replayed request_id, a 409) so it does not eat the hourly
   * budget of a real batch (Checker MED-2).
   */
  untake(key: string): void {
    const list = this.stamps.get(key);
    if (!list || list.length === 0) return;
    list.pop();
    if (list.length === 0) this.stamps.delete(key);
  }

  /** Events currently counted for `key`. */
  count(key: string): number {
    const t = this.now();
    return (this.stamps.get(key) ?? []).filter((s) => t - s < this.windowMs).length;
  }

  /** Drop keys with no recent events so the map cannot grow without bound. */
  sweep(): void {
    const t = this.now();
    for (const [k, v] of this.stamps) {
      const live = v.filter((s) => t - s < this.windowMs);
      if (live.length === 0) this.stamps.delete(k);
      else this.stamps.set(k, live);
    }
  }

  get size(): number {
    return this.stamps.size;
  }
}

export class InflightLimiter {
  private readonly inflight = new Map<string, number>();
  constructor(public readonly max: number) {}

  acquire(key: string): boolean {
    const n = this.inflight.get(key) ?? 0;
    if (n >= this.max) return false;
    this.inflight.set(key, n + 1);
    return true;
  }

  release(key: string): void {
    const n = this.inflight.get(key) ?? 0;
    if (n <= 1) this.inflight.delete(key);
    else this.inflight.set(key, n - 1);
  }

  current(key: string): number {
    return this.inflight.get(key) ?? 0;
  }
}

const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-f:.]+$/i;

/** Normalise one IP literal (strips brackets and an IPv4 port); null when it is not an IP. */
export function ipLiteral(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.length > 64) return null;
  const bare = trimmed.replace(/^\[|\]$/g, "").replace(/:\d+$/, (m) => (trimmed.includes(".") ? "" : m));
  if (IPV4.test(bare) || (bare.includes(":") && IPV6.test(bare) && bare.length <= 45)) return bare.toLowerCase();
  return null;
}

/** Which proxy header names the client (env TRUST_IP_HEADER). */
export type TrustIpHeader = "xff-first" | "x-real-ip" | "fastly-client-ip";
export const TRUST_IP_HEADER_MODES: readonly TrustIpHeader[] = ["xff-first", "x-real-ip", "fastly-client-ip"];

export function parseTrustIpHeader(raw: string | undefined): TrustIpHeader {
  const v = (raw ?? "").trim().toLowerCase() as TrustIpHeader;
  return TRUST_IP_HEADER_MODES.includes(v) ? v : "xff-first";
}

export interface ResolvedClientIp {
  /** Limiter key: an IP literal when trusted, otherwise a per-request `req:` token. */
  ip: string;
  source: TrustIpHeader | "none";
  /** False when no header yielded a valid IP; per-IP limits must then not apply (nothing to punish). */
  trusted: boolean;
  /** True when two valid sources name different clients (what the hourly report surfaces). */
  disagree: boolean;
  /** Valid IPs seen per header, for the fingerprint-only report. */
  seen: { xffFirst: string | null; realIp: string | null; fastly: string | null };
}

/**
 * Client IP for rate limiting (Checker MED-A).
 *
 * Exactly one header is the trusted source, chosen by TRUST_IP_HEADER:
 *   xff-first (default)  first hop of X-Forwarded-For (what Railway's edge sets;
 *                        correct even in the "Fastly in path" pattern where
 *                        X-Real-IP carries the Fastly edge address)
 *   x-real-ip            X-Real-IP, explicitly trusted even when others disagree
 *   fastly-client-ip     Fastly-Client-Ip
 * When the trusted header is missing or not an IP literal the others are tried,
 * except that X-Real-IP is ignored (unless explicitly configured) when
 * Fastly-Client-Ip is present or when it disagrees with a valid XFF first hop:
 * in both cases it is most likely the edge, not the client, and would collapse
 * every user behind one POP into one bucket.
 *
 * When nothing resolves the caller gets a unique `req:` key: per-IP limits
 * then do not apply to that request (the per-user limits still do), but no
 * shared bucket can be filled by one client to punish everyone else.
 */
export function resolveClientIp(
  get: (name: string) => string | undefined,
  mode: TrustIpHeader = "xff-first",
  mintKey: () => string = () => `req:${randomBytes(8).toString("hex")}`,
): ResolvedClientIp {
  const xffFirst = ipLiteral((get("x-forwarded-for") ?? get("X-Forwarded-For") ?? "").split(",")[0]);
  const realIp = ipLiteral(get("x-real-ip") ?? get("X-Real-IP"));
  const fastlyPresent = (get("fastly-client-ip") ?? get("Fastly-Client-Ip") ?? "").trim().length > 0;
  const fastly = ipLiteral(get("fastly-client-ip") ?? get("Fastly-Client-Ip"));
  const seen = { xffFirst, realIp, fastly };

  const valid = [xffFirst, realIp, fastly].filter((v): v is string => v !== null);
  const disagree = new Set(valid).size > 1;

  const realIpUsable = mode === "x-real-ip" || (!fastlyPresent && !(xffFirst !== null && realIp !== null && xffFirst !== realIp));
  const candidates: Array<[TrustIpHeader, string | null]> =
    mode === "x-real-ip"
      ? [["x-real-ip", realIp], ["xff-first", xffFirst], ["fastly-client-ip", fastly]]
      : mode === "fastly-client-ip"
        ? [["fastly-client-ip", fastly], ["xff-first", xffFirst], ["x-real-ip", realIpUsable ? realIp : null]]
        : [["xff-first", xffFirst], ["fastly-client-ip", fastly], ["x-real-ip", realIpUsable ? realIp : null]];

  for (const [source, ip] of candidates) {
    if (ip) return { ip, source, trusted: true, disagree, seen };
  }
  return { ip: mintKey(), source: "none", trusted: false, disagree, seen };
}

/** Limiter key only; see resolveClientIp. */
export function clientIp(get: (name: string) => string | undefined, mode: TrustIpHeader = "xff-first"): string {
  return resolveClientIp(get, mode).ip;
}

/**
 * Emits one fingerprint-only line per hour per outcome (agree / disagree) so
 * the header behaviour of the live edge can be read off the Railway log and
 * TRUST_IP_HEADER set accordingly. Never logs an address in clear.
 */
export class IpHeaderReporter {
  private readonly lastAt = new Map<string, number>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly intervalMs: number = 60 * 60 * 1000,
    private readonly log: (line: string) => void = (l) => console.log(l),
    private readonly mode: TrustIpHeader = "xff-first",
  ) {}

  /** Returns true when a line was written. */
  note(r: ResolvedClientIp): boolean {
    const outcome = r.disagree ? "disagree" : "agree";
    const t = this.now();
    const last = this.lastAt.get(outcome);
    if (last !== undefined && t - last < this.intervalMs) return false;
    this.lastAt.set(outcome, t);
    const fp = (v: string | null) => (v === null ? "-" : fingerprint(v));
    this.log(
      `[ClientIP] report mode=${this.mode} agree=${!r.disagree} used=${r.source} ` +
        `xff_first=${fp(r.seen.xffFirst)} x_real_ip=${fp(r.seen.realIp)} fastly_client_ip=${fp(r.seen.fastly)}`,
    );
    return true;
  }
}
