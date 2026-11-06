/**
 * In-memory rate limiting primitives (single Railway instance).
 *
 *   SlidingWindowLimiter  — at most `max` events per key per `windowMs`
 *   InflightLimiter       — at most `max` concurrent operations per key
 *   clientIp(headers)     — first hop of X-Forwarded-For (Railway's edge sets it),
 *                           falling back to a fixed token so the limiter still
 *                           applies when the header is missing.
 */

export class SlidingWindowLimiter {
  private readonly stamps = new Map<string, number[]>();
  constructor(
    public readonly max: number,
    public readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Record one event for `key`; false when the key is over its limit. */
  take(key: string): boolean {
    const t = this.now();
    const list = (this.stamps.get(key) ?? []).filter((s) => t - s < this.windowMs);
    if (list.length >= this.max) {
      this.stamps.set(key, list);
      return false;
    }
    list.push(t);
    this.stamps.set(key, list);
    return true;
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

/**
 * Client IP for rate limiting. Railway terminates TLS at its edge and sets
 * X-Forwarded-For; the first hop is the client. Anything that is not an IP
 * literal collapses to "invalid" so a forged header cannot mint unlimited keys.
 */
export function clientIp(get: (name: string) => string | undefined): string {
  const xff = get("x-forwarded-for") ?? get("X-Forwarded-For");
  const first = (xff ?? "").split(",")[0]?.trim() ?? "";
  if (first) {
    const bare = first.replace(/^\[|\]$/g, "").replace(/:\d+$/, (m) => (first.includes(".") ? "" : m));
    if (IPV4.test(bare) || (bare.includes(":") && IPV6.test(bare) && bare.length <= 45)) return bare.toLowerCase();
    return "invalid";
  }
  return "unknown";
}
