/**
 * 1.0.20 cron routes (docs/SUBSCRIPTION_OFFER_STRATEGY_2026-12-14.md §4.4):
 *   POST /api/cron/monthly-grants    annual Pro: 50 credits a month, months 2..12, idempotent key per (anchor event, month index)
 *   POST /api/cron/renewal-notices   §17602 notice 3 days before an intro month renews at $19, once per intro period
 *
 * Invariants under test:
 *   - shared-secret header, constant-time, 401 without it, 503 when unset in production
 *   - a daily run never grants the same month twice (ledger key checked before the RPC; RPC key is unique)
 *   - month index comes from the annual purchase anchor (never the calendar month); index 0 is the webhook's grant
 *   - no grant before the anniversary, none after index 11, none for a lapsed/expired/non-annual profile
 *   - notices: due window (≤ 4 days, late flag < 3), cancelled or switched subscribers skipped, one row per intro,
 *     the address never reaches logs or the notices row, queued (not dropped) when no sender is configured
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createCronRouter, monthIndexSince, type CronDeps } from "./routes/cron";
import type { NoticeMessage, NoticeSender } from "./lib/notice-email";
import { buildIntroRenewalNotice, describeRenewalDay } from "./lib/notice-email";

const SECRET = "cron_secret_value_1234567890abcdef";
const USER = "11111111-2222-4333-8444-555555555555";
const USER2 = "22222222-2222-4333-8444-555555555555";
const DAY = 86_400_000;
const ANNUAL = "professional_annual_119";
const MONTHLY = "professional_monthly_19";
const EMAIL = "agent@example.com";

type Row = Record<string, any>;

/** JSON path support for the two filters the routes use: meta->>request_id, payload->>period_type. */
function col(row: Row, key: string): unknown {
  const m = key.match(/^(\w+)->>(\w+)$/);
  if (m) return (row[m[1]!] ?? {})[m[2]!] ?? null;
  return row[key];
}

/**
 * Live column lists (information_schema, read-only query 2026-12-22). The fake answers a reference to any
 * other column the way PostgREST does (42703) and records it in `badColumns`, which afterEach asserts is
 * empty, so a route that names a column the real table lacks fails here instead of only in production.
 */
const SCHEMA: Record<string, ReadonlySet<string>> = {
  webhook_events: new Set(["id", "event_id", "event_type", "user_id", "product_id", "environment", "payload", "processed_at", "error"]),
  profiles: new Set(["user_id", "plan", "storage_bytes_used", "free_credits_reset_at", "created_at", "updated_at", "marketing_opt_in", "marketing_opt_in_at", "subscription_product_id", "subscription_expires_at", "subscription_will_renew", "subscription_updated_at"]),
  credit_ledger: new Set(["id", "user_id", "delta", "reason", "source_id", "created_at", "request_id", "plan", "meta"]),
  notices: new Set(["id", "user_id", "kind", "request_id", "due_at", "channel", "status", "sent_at", "meta", "created_at"]),
};
/** `meta->>request_id` names the column `meta`. */
const baseCol = (key: string) => key.split("->")[0]!.trim();

class FakeDb {
  badColumns: string[] = [];
  tables: { profiles: Row[]; webhook_events: Row[]; credit_ledger: Row[]; notices: Row[] } = { profiles: [], webhook_events: [], credit_ledger: [], notices: [] };
  rpcs: Array<{ name: string; args: Row }> = [];
  rpcResult: Record<string, (args: Row) => unknown> = {};
  users: Record<string, { email: string | null } | null> = {};
  nextId = 1;
  failUpdate: ((table: string, patch: Row) => boolean) | null = null;
  client(): SupabaseClient {
    const db = this;
    return {
      from(table: string) { return new Query(db, table); },
      async rpc(name: string, args: Row) {
        db.rpcs.push({ name, args });
        const f = db.rpcResult[name];
        return { data: f ? f(args) : null, error: null };
      },
      auth: { admin: { async getUserById(id: string) {
        const u = db.users[id];
        return u === undefined ? { data: { user: null }, error: { message: "not found" } } : { data: { user: u ? { id, email: u.email } : null }, error: null };
      } } },
    } as unknown as SupabaseClient;
  }
}

class Query {
  private filters: Array<(r: Row) => boolean> = [];
  private op: "select" | "insert" | "update" = "select";
  private patch: Row = {};
  private rowsIn: Row[] = [];
  private orderKey: { k: string; asc: boolean } | null = null;
  private lim: number | null = null;
  private unknownCols: string[] = [];
  constructor(private db: FakeDb, private table: string) {}
  /** Every column the query names must exist on the live table. */
  private use(...keys: string[]) {
    const known = SCHEMA[this.table];
    if (!known) { this.unknownCols.push(`${this.table}(table)`); return; }
    for (const k of keys) { const c = baseCol(k); if (c && c !== "*" && !known.has(c)) this.unknownCols.push(`${this.table}.${c}`); }
  }
  select(cols = "*") { this.op = "select"; this.use(...cols.split(",")); return this; }
  insert(rows: Row | Row[]) { this.op = "insert"; this.rowsIn = Array.isArray(rows) ? rows : [rows]; for (const r of this.rowsIn) this.use(...Object.keys(r)); return this; }
  update(patch: Row) { this.op = "update"; this.patch = patch; this.use(...Object.keys(patch)); return this; }
  eq(k: string, v: unknown) { this.use(k); this.filters.push((r) => col(r, k) === v); return this; }
  neq(k: string, v: unknown) { this.use(k); this.filters.push((r) => col(r, k) !== v); return this; }
  in(k: string, vs: unknown[]) { this.use(k); this.filters.push((r) => vs.includes(col(r, k))); return this; }
  is(k: string, v: unknown) { this.use(k); this.filters.push((r) => (col(r, k) ?? null) === v); return this; }
  gt(k: string, v: string) { this.use(k); this.filters.push((r) => String(col(r, k)) > v); return this; }
  gte(k: string, v: string) { this.use(k); this.filters.push((r) => String(col(r, k)) >= v); return this; }
  lt(k: string, v: string) { this.use(k); this.filters.push((r) => String(col(r, k)) < v); return this; }
  filter(k: string, opr: string, v: unknown) { if (opr !== "eq") throw new Error("fake: only eq"); return this.eq(k, v); }
  order(k: string, o: { ascending?: boolean } = {}) { this.use(k); this.orderKey = { k, asc: o.ascending !== false }; return this; }
  limit(n: number) { this.lim = n; return this; }
  private get t(): Row[] { return ((this.db.tables as unknown as Record<string, Row[]>)[this.table] ??= []); }
  private rows() {
    let out = this.t.filter((r) => this.filters.every((f) => f(r)));
    if (this.orderKey) {
      const { k, asc } = this.orderKey;
      out = [...out].sort((a, b) => (String(col(a, k)) < String(col(b, k)) ? -1 : 1) * (asc ? 1 : -1));
    }
    if (this.lim !== null) out = out.slice(0, this.lim);
    return out;
  }
  /** PostgREST answers an unknown column with 42703 (undefined_column) and no data. */
  private schemaError() {
    // Seeded rows must match the live table too, or a test could pass on a column that only the fake has.
    for (const r of this.t) this.use(...Object.keys(r));
    if (this.unknownCols.length === 0) return null;
    this.db.badColumns.push(...this.unknownCols);
    return { data: null, error: { code: "42703", message: `column ${this.unknownCols[0]} does not exist` } };
  }
  async maybeSingle() { return this.schemaError() ?? { data: this.rows()[0] ?? null, error: null }; }
  then(resolve: (v: unknown) => void) { resolve(this.schemaError() ?? this.exec()); }
  private exec() {
    if (this.op === "insert") {
      const t = this.t;
      for (const row of this.rowsIn) {
        if (this.table === "notices" && t.some((r) => r.request_id === row.request_id)) return { error: { code: "23505", message: "duplicate key" } };
        const defaults: Row = { id: this.db.nextId++ };
        if (SCHEMA[this.table]!.has("created_at")) defaults.created_at = new Date().toISOString();
        t.push({ ...defaults, ...row });
      }
      return { error: null };
    }
    if (this.op === "update") {
      if (this.db.failUpdate?.(this.table, this.patch)) return { error: { code: "08006", message: "connection lost" } };
      for (const r of this.rows()) Object.assign(r, this.patch);
      return { error: null };
    }
    return { data: this.rows(), error: null };
  }
}

let db: FakeDb;
let app: Hono;
let secret: string | undefined;
let production: boolean;
let nowMs: number;
let sender: NoticeSender | null;
let sent: Array<{ to: string; message: NoticeMessage }>;
let alerts: string[];
let logged: string[];
let logSpies: Array<ReturnType<typeof spyOn>> = [];

function deps(): CronDeps {
  return {
    getSupabase: () => db.client(),
    getSecret: () => secret,
    isProduction: () => production,
    now: () => nowMs,
    sender: () => sender,
    alert: async (m) => { alerts.push(m); return true; },
  };
}

beforeEach(() => {
  db = new FakeDb();
  secret = SECRET;
  production = true;
  nowMs = Date.UTC(2027, 0, 15, 12, 0, 0); // 2027-01-15 12:00Z
  sent = [];
  alerts = [];
  logged = [];
  sender = { channel: "email", name: "fake", async send(to, message) { sent.push({ to, message }); return true; } };
  app = new Hono();
  app.route("/api/cron", createCronRouter(deps()));
  logSpies = (["log", "warn", "error"] as const).map((m) =>
    spyOn(console, m).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); }),
  );
  db.rpcResult.server_grant_subscription_credits = () => ({ granted: true, delta: 50 });
  db.rpcResult.get_user_credit_balance = () => 41;
});
afterEach(() => {
  logSpies.forEach((s) => s.mockRestore());
  // HIGH-1 (audit 2026-12-22): a query naming a column the live table lacks must fail the test that ran it.
  expect(db.badColumns).toEqual([]);
});

async function post(path: string, auth: string | null = SECRET, query = "") {
  const headers: Record<string, string> = {};
  if (auth !== null) headers["x-cron-secret"] = auth;
  const res = await app.fetch(new Request(`http://localhost/api/cron/${path}${query}`, { method: "POST", headers }));
  return { status: res.status, body: (await res.json()) as Row };
}

const iso = (ms: number) => new Date(ms).toISOString();

function annualProfile(over: Row = {}) {
  db.tables.profiles.push({ user_id: USER, plan: "professional", subscription_product_id: ANNUAL, subscription_expires_at: iso(nowMs + 300 * DAY), subscription_will_renew: true, ...over });
}
function annualPurchase(purchasedMs: number, over: Row = {}) {
  db.tables.webhook_events.push({
    event_id: "evt_annual_1", event_type: "INITIAL_PURCHASE", user_id: USER, product_id: ANNUAL, environment: "PRODUCTION", error: null,
    processed_at: iso(purchasedMs), payload: { purchased_at_ms: purchasedMs, expiration_at_ms: purchasedMs + 365 * DAY, period_type: "NORMAL" }, ...over,
  });
}
function introPurchase(expMs: number, over: Row = {}) {
  db.tables.webhook_events.push({
    event_id: "evt_intro_1", event_type: "INITIAL_PURCHASE", user_id: USER, product_id: MONTHLY, environment: "PRODUCTION", error: null,
    processed_at: iso(expMs - 30 * DAY), payload: { purchased_at_ms: expMs - 30 * DAY, expiration_at_ms: expMs, period_type: "INTRO", price: 4.99 }, ...over,
  });
  db.tables.profiles.push({ user_id: USER, plan: "professional", subscription_product_id: MONTHLY, subscription_expires_at: iso(expMs), subscription_will_renew: true });
  db.users[USER] = { email: EMAIL };
}

// ─── Live schema (HIGH-1, audit 2026-12-22) ──────────────────────────────────

describe("cron queries match the live schema", () => {
  test("the fake answers a nonexistent column with 42703, like PostgREST", async () => {
    const r = (await db.client().from("webhook_events").select("event_id, created_at")) as unknown as { data: unknown; error: { code: string } | null };
    expect(r.error?.code).toBe("42703");
    expect(r.data).toBeNull();
    expect(db.badColumns).toEqual(["webhook_events.created_at"]);
    db.badColumns = []; // consumed by this self-test
  });
  test("monthly-grants: annual anchor found by processed_at → grant, no lookup_error", async () => {
    annualProfile(); annualPurchase(nowMs - 40 * DAY);
    db.rpcResult.server_grant_subscription_credits = () => ({ granted: true, delta: 50 });
    const { status, body } = await post("monthly-grants");
    expect(status).toBe(200);
    expect(body.skipped.lookup_error).toBeUndefined();
    expect(body.granted).toBe(1);
  });
  test("monthly-grants: newest anchor by purchase time wins even if an older event was processed later (retry)", async () => {
    annualProfile();
    const oldBuy = nowMs - 400 * DAY, newBuy = nowMs - 40 * DAY;
    annualPurchase(newBuy, { event_id: "evt_new", event_type: "RENEWAL" });
    annualPurchase(oldBuy, { event_id: "evt_old", processed_at: iso(nowMs - 1 * DAY) }); // retried yesterday
    db.rpcResult.server_grant_subscription_credits = () => ({ granted: true, delta: 50 });
    const { body } = await post("monthly-grants");
    expect(body.granted).toBe(1);
    expect(db.rpcs[0]!.args.p_event_id).toBe("annual:evt_new:1");
  });
  test("renewal-notices: runs (no 500) and the 60-day scan window is on processed_at", async () => {
    introPurchase(nowMs + 2 * DAY);
    const ok = await post("renewal-notices");
    expect(ok.status).toBe(200);
    expect(ok.body.sent).toBe(1);
    // Same event but processed 61 days ago → outside the scan window, not even looked at.
    db.tables.webhook_events = []; db.tables.profiles = []; db.tables.notices = []; sent = [];
    introPurchase(nowMs + 2 * DAY, { processed_at: iso(nowMs - 61 * DAY) });
    const old = await post("renewal-notices");
    expect(old.status).toBe(200);
    expect(old.body.sent).toBe(0);
    expect(sent.length).toBe(0);
  });
});

// ─── Auth ─────────────────────────────────────────────────────────────────────

describe("cron auth", () => {
  test("missing or wrong secret → 401; nothing runs", async () => {
    annualProfile(); annualPurchase(nowMs - 40 * DAY);
    expect((await post("monthly-grants", null)).status).toBe(401);
    expect((await post("monthly-grants", "wrong")).status).toBe(401);
    expect((await post("renewal-notices", null)).status).toBe(401);
    expect(db.rpcs.length).toBe(0);
  });
  test("Authorization: Bearer form is accepted too", async () => {
    const res = await app.fetch(new Request("http://localhost/api/cron/monthly-grants", { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }));
    expect(res.status).toBe(200);
  });
  test("secret unset in production → 503; in dev → runs", async () => {
    secret = undefined;
    expect((await post("monthly-grants", null)).status).toBe(503);
    production = false;
    expect((await post("monthly-grants", null)).status).toBe(200);
  });
  test("the secret never appears in logs", async () => {
    await post("monthly-grants", "wrong");
    await post("monthly-grants");
    expect(logged.join("\n")).not.toContain(SECRET);
  });
  test("GET is not a cron trigger", async () => {
    const res = await app.fetch(new Request("http://localhost/api/cron/monthly-grants", { headers: { "x-cron-secret": SECRET } }));
    expect(res.status).toBe(404);
  });
});

// ─── monthIndexSince ──────────────────────────────────────────────────────────

describe("monthIndexSince", () => {
  const d = (y: number, m: number, day: number, h = 12) => Date.UTC(y, m - 1, day, h);
  test("0 before the first anniversary, 1 on it, counts whole months", () => {
    expect(monthIndexSince(d(2027, 1, 15), d(2027, 1, 15))).toBe(0);
    expect(monthIndexSince(d(2027, 1, 15), d(2027, 2, 14))).toBe(0);
    expect(monthIndexSince(d(2027, 1, 15), d(2027, 2, 15, 0))).toBe(1);
    expect(monthIndexSince(d(2027, 1, 15), d(2027, 7, 15))).toBe(6);
    expect(monthIndexSince(d(2027, 1, 15), d(2028, 1, 14))).toBe(11);
    expect(monthIndexSince(d(2027, 1, 15), d(2028, 1, 15))).toBe(12);
  });
  test("a 31st anchor lands on the last day of shorter months (Jan 31 → Feb 28 → Mar 31)", () => {
    expect(monthIndexSince(d(2027, 1, 31), d(2027, 2, 27))).toBe(0);
    expect(monthIndexSince(d(2027, 1, 31), d(2027, 2, 28))).toBe(1);
    expect(monthIndexSince(d(2027, 1, 31), d(2027, 3, 30))).toBe(1);
    expect(monthIndexSince(d(2027, 1, 31), d(2027, 3, 31))).toBe(2);
  });
  test("never negative, never NaN", () => {
    expect(monthIndexSince(d(2027, 3, 1), d(2027, 1, 1))).toBe(0);
    expect(monthIndexSince(Number.NaN, d(2027, 1, 1))).toBe(0);
  });
});

// ─── monthly-grants ───────────────────────────────────────────────────────────

describe("POST /api/cron/monthly-grants", () => {
  test("no annual subscribers → nothing granted, 200", async () => {
    const r = await post("monthly-grants");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, checked: 0, granted: 0 });
    expect(db.rpcs.length).toBe(0);
  });

  test("before the first anniversary nothing is granted (index 0 was the webhook's grant)", async () => {
    annualProfile(); annualPurchase(nowMs - 20 * DAY);
    const r = await post("monthly-grants");
    expect(r.body).toMatchObject({ checked: 1, granted: 0 });
    expect(r.body.skipped).toMatchObject({ not_due: 1 });
    expect(db.rpcs.length).toBe(0);
  });

  test("one month after the annual purchase: grants index 1 under monthly_grant:professional:annual:<evt>:1", async () => {
    const purchased = Date.UTC(2026, 11, 15, 9); // 2026-12-15
    annualProfile(); annualPurchase(purchased);
    const r = await post("monthly-grants");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ checked: 1, granted: 1 });
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: "annual:evt_annual_1:1" } }]);
  });

  test("the daily run is idempotent: an existing ledger row for the key skips the RPC", async () => {
    annualProfile(); annualPurchase(Date.UTC(2026, 11, 15, 9));
    db.tables.credit_ledger.push({ user_id: USER, meta: { request_id: "monthly_grant:professional:annual:evt_annual_1:1" } });
    const r = await post("monthly-grants");
    expect(r.body).toMatchObject({ checked: 1, granted: 0 });
    expect(r.body.skipped).toMatchObject({ already_granted: 1 });
    expect(db.rpcs.length).toBe(0);
  });

  test("the RPC's own duplicate/cap outcome is reported, not counted as granted", async () => {
    annualProfile(); annualPurchase(Date.UTC(2026, 11, 15, 9));
    db.rpcResult.server_grant_subscription_credits = () => ({ granted: false, reason: "duplicate_period" });
    const r = await post("monthly-grants");
    expect(r.body).toMatchObject({ checked: 1, granted: 0 });
    expect(r.body.skipped).toMatchObject({ rpc_not_granted: 1 });
  });

  test("index 11 is the last cron grant; at 12 months the RENEWAL webhook re-anchors (no cron grant)", async () => {
    annualProfile({ subscription_expires_at: iso(nowMs + 60 * DAY) }); // still inside the paid year (billing grace) on both dates below
    annualPurchase(Date.UTC(2026, 1, 15, 9)); // 2026-02-15 → 11 months before 2027-01-15
    let r = await post("monthly-grants");
    expect(db.rpcs.at(-1)?.args.p_event_id).toBe("annual:evt_annual_1:11");
    expect(r.body.granted).toBe(1);
    db.rpcs = [];
    nowMs = Date.UTC(2027, 1, 20, 12); // 2027-02-20: 12 months
    r = await post("monthly-grants");
    expect(db.rpcs.length).toBe(0);
    expect(r.body.skipped).toMatchObject({ period_complete: 1 });
  });

  test("the newest annual purchase/renewal is the anchor (a RENEWAL after 12 months restarts the count)", async () => {
    annualProfile();
    annualPurchase(Date.UTC(2025, 11, 1, 9));                                                    // old purchase
    annualPurchase(Date.UTC(2026, 11, 1, 9), { event_id: "evt_annual_renewal", event_type: "RENEWAL" }); // renewal 2026-12-01
    await post("monthly-grants");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: "annual:evt_annual_renewal:1" } }]);
  });

  test("PRODUCT_CHANGE rows, sandbox rows and failed rows are never anchors", async () => {
    annualProfile();
    annualPurchase(Date.UTC(2026, 11, 1, 9), { event_id: "evt_change", event_type: "PRODUCT_CHANGE" });
    annualPurchase(Date.UTC(2026, 11, 2, 9), { event_id: "evt_sandbox", environment: "SANDBOX" });
    annualPurchase(Date.UTC(2026, 11, 3, 9), { event_id: "evt_failed", error: "unresolved_user:no_profile" });
    const r = await post("monthly-grants");
    expect(db.rpcs.length).toBe(0);
    expect(r.body.skipped).toMatchObject({ no_anchor: 1 });
  });

  test("expired, lapsed or monthly profiles are not candidates", async () => {
    annualProfile({ subscription_expires_at: iso(nowMs - DAY) });
    db.tables.profiles.push({ user_id: USER2, plan: "professional", subscription_product_id: MONTHLY, subscription_expires_at: iso(nowMs + 20 * DAY) });
    annualPurchase(Date.UTC(2026, 11, 1, 9));
    const r = await post("monthly-grants");
    expect(r.body.checked).toBe(0);
    expect(db.rpcs.length).toBe(0);
  });

  test("a profile whose plan is no longer paid (refund) is skipped even with a future expiry", async () => {
    annualProfile({ plan: "free" });
    annualPurchase(Date.UTC(2026, 11, 1, 9));
    const r = await post("monthly-grants");
    expect(db.rpcs.length).toBe(0);
    expect(r.body.checked).toBe(0);
  });

  test("?dry=1 reports what would be granted and calls nothing", async () => {
    annualProfile(); annualPurchase(Date.UTC(2026, 11, 15, 9));
    const r = await post("monthly-grants", SECRET, "?dry=1");
    expect(r.body).toMatchObject({ dry: true, checked: 1, would_grant: 1, granted: 0 });
    expect(db.rpcs.length).toBe(0);
  });

  test("user ids are fingerprinted in logs, never written in full", async () => {
    annualProfile(); annualPurchase(Date.UTC(2026, 11, 15, 9));
    await post("monthly-grants");
    const text = logged.join("\n");
    expect(text).toContain("uuid:11111111");
    expect(text).not.toContain(USER);
  });
});

// ─── renewal-notices ──────────────────────────────────────────────────────────

describe("POST /api/cron/renewal-notices", () => {
  // 2026-12-21 incident: RevenueCat reports an Apple ID that subscribed before (a lapsed
  // resubscribe, or a receipt moved by TRANSFER) as RENEWAL, still with period_type INTRO.
  // That intro month renews at $19 like any other and needs the same §17602 notice.
  test("an intro month that arrived as a RENEWAL (period_type INTRO) gets the notice too", async () => {
    introPurchase(nowMs + 3 * DAY, { event_id: "evt_intro_renewal", event_type: "RENEWAL" });
    const r = await post("renewal-notices");
    expect(r.body).toMatchObject({ checked: 1, sent: 1 });
    expect(db.tables.notices[0]).toMatchObject({ request_id: "intro_renewal:evt_intro_renewal", status: "sent" });
  });
  test("a NORMAL-period RENEWAL never gets an intro notice", async () => {
    introPurchase(nowMs + 3 * DAY, { event_id: "evt_normal_renewal", event_type: "RENEWAL", payload: { purchased_at_ms: nowMs - 27 * DAY, expiration_at_ms: nowMs + 3 * DAY, period_type: "NORMAL" } });
    const r = await post("renewal-notices");
    expect(r.body).toMatchObject({ checked: 0, sent: 0 });
  });
  test("an intro month ending in 3 days gets exactly one notice, recorded without the address", async () => {
    introPurchase(nowMs + 3 * DAY);
    const r = await post("renewal-notices");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ checked: 1, sent: 1 });
    expect(sent.length).toBe(1);
    expect(sent[0]!.to).toBe(EMAIL);
    expect(sent[0]!.message.subject).toMatch(/intro month ends/);
    expect(sent[0]!.message.text).toContain("$19/month");
    expect(sent[0]!.message.text).toContain("41 banked");
    const row = db.tables.notices[0]!;
    expect(row).toMatchObject({ user_id: USER, kind: "intro_renewal", request_id: "intro_renewal:evt_intro_1", channel: "email", status: "sent" });
    expect(row.sent_at).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(EMAIL);
    expect(logged.join("\n")).not.toContain(EMAIL);
    expect(logged.join("\n")).not.toContain(USER);
  });

  test("the second daily run sends nothing (one notice per intro period)", async () => {
    introPurchase(nowMs + 3 * DAY);
    await post("renewal-notices");
    nowMs += DAY;
    const r = await post("renewal-notices");
    expect(r.body).toMatchObject({ sent: 0 });
    expect(r.body.skipped).toMatchObject({ already_sent: 1 });
    expect(sent.length).toBe(1);
    expect(db.tables.notices.length).toBe(1);
  });

  test("due window: not yet at 5 days; late flag under 3 days; nothing after the renewal passed", async () => {
    introPurchase(nowMs + 5 * DAY);
    let r = await post("renewal-notices");
    expect(r.body.sent).toBe(0);
    expect(r.body.skipped).toMatchObject({ not_due: 1 });

    db.tables.webhook_events = []; db.tables.profiles = []; db.tables.notices = [];
    introPurchase(nowMs + 2 * DAY);
    r = await post("renewal-notices");
    expect(r.body.sent).toBe(1);
    expect(db.tables.notices[0]!.meta).toMatchObject({ late: true, lead_days: 2 });

    db.tables.webhook_events = []; db.tables.profiles = []; db.tables.notices = []; sent = [];
    introPurchase(nowMs - DAY);
    r = await post("renewal-notices");
    expect(sent.length).toBe(0);
    expect(r.body.skipped).toMatchObject({ expired: 1 });
  });

  test("a cancelled intro (will_renew=false) gets no notice; an uncancelled one later does", async () => {
    introPurchase(nowMs + 3 * DAY);
    db.tables.profiles[0]!.subscription_will_renew = false;
    let r = await post("renewal-notices");
    expect(sent.length).toBe(0);
    expect(r.body.skipped).toMatchObject({ cancelled: 1 });
    db.tables.profiles[0]!.subscription_will_renew = true;
    r = await post("renewal-notices");
    expect(sent.length).toBe(1);
  });

  test("a subscriber who already switched to annual (profile product differs) is skipped", async () => {
    introPurchase(nowMs + 3 * DAY);
    db.tables.profiles[0]!.subscription_product_id = ANNUAL;
    const r = await post("renewal-notices");
    expect(sent.length).toBe(0);
    expect(r.body.skipped).toMatchObject({ product_changed: 1 });
  });

  test("a NORMAL (non-intro) purchase never triggers a notice", async () => {
    introPurchase(nowMs + 3 * DAY, { payload: { purchased_at_ms: nowMs - 27 * DAY, expiration_at_ms: nowMs + 3 * DAY, period_type: "NORMAL" } });
    const r = await post("renewal-notices");
    expect(r.body.checked).toBe(0);
    expect(sent.length).toBe(0);
  });

  test("sandbox and unresolved intro events are ignored", async () => {
    introPurchase(nowMs + 3 * DAY, { environment: "SANDBOX" });
    db.tables.webhook_events.push({ ...db.tables.webhook_events[0]!, event_id: "evt_x", environment: "PRODUCTION", user_id: null, error: "unresolved_user:anonymous_unclaimed" });
    const r = await post("renewal-notices");
    expect(r.body.checked).toBe(0);
  });

  test("no sender configured: the notice is queued (status queued, channel manual) and an operator alert fires; a later run with a sender sends it", async () => {
    sender = null;
    introPurchase(nowMs + 3 * DAY);
    let r = await post("renewal-notices");
    expect(r.body).toMatchObject({ sent: 0, queued: 1 });
    expect(db.tables.notices[0]).toMatchObject({ status: "queued", channel: "manual" });
    expect(alerts.length).toBe(1);
    expect(alerts[0]).toMatch(/1 .*queued/);
    expect(alerts[0]).not.toContain(EMAIL);
    expect(alerts[0]).not.toContain(USER);

    sender = { channel: "email", name: "fake", async send(to, message) { sent.push({ to, message }); return true; } };
    r = await post("renewal-notices");
    expect(sent.length).toBe(1);
    expect(db.tables.notices.length).toBe(1);
    expect(db.tables.notices[0]).toMatchObject({ status: "sent", channel: "email" });
  });

  test("a provider failure is recorded as failed and retried on the next run, at most 3 attempts", async () => {
    introPurchase(nowMs + 3 * DAY);
    sender = { channel: "email", name: "fake", async send() { return false; } };
    for (let i = 0; i < 4; i++) await post("renewal-notices");
    expect(db.tables.notices.length).toBe(1);
    expect(db.tables.notices[0]).toMatchObject({ status: "failed" });
    expect(db.tables.notices[0]!.meta.attempts).toBe(3);
  });

  test("a user with no email address is recorded as queued/manual (never silently dropped)", async () => {
    introPurchase(nowMs + 3 * DAY);
    db.users[USER] = { email: null };
    const r = await post("renewal-notices");
    expect(sent.length).toBe(0);
    expect(r.body).toMatchObject({ queued: 1 });
    expect(db.tables.notices[0]).toMatchObject({ status: "queued", channel: "manual" });
    expect(db.tables.notices[0]!.meta.reason).toBe("no_email");
  });

  // Checker M1 (backend round 1): the status write was never checked, so a failed write re-sent the email.
  test("M1: a failed 'sent' write is detected, the user is not emailed again, and the run surfaces it", async () => {
    introPurchase(nowMs + 3.5 * DAY);
    db.failUpdate = (t, patch) => t === "notices" && patch.status === "sent";
    const r1 = await post("renewal-notices");
    expect(sent.length).toBe(1);
    expect(r1.body).toMatchObject({ sent: 1, mark_errors: 1 });
    expect(alerts.join("\n")).toMatch(/status write failed/);
    expect(logged.join("\n")).toContain("notice_mark_failed");
    db.failUpdate = null;
    nowMs += DAY / 4;
    const r2 = await post("renewal-notices");
    expect(sent.length).toBe(1); // still one email
    expect(r2.body).toMatchObject({ sent: 0 });
    expect((r2.body.skipped as Row).send_unconfirmed).toBe(1);
  });

  test("M1: if the pre-send claim write fails, nothing is emailed", async () => {
    introPurchase(nowMs + 3.5 * DAY);
    db.failUpdate = (t) => t === "notices";
    const r1 = await post("renewal-notices");
    expect(sent.length).toBe(0);
    expect(r1.body).toMatchObject({ sent: 0, mark_errors: 1 });
    db.failUpdate = null;
    await post("renewal-notices");
    expect(sent.length).toBe(1);
  });

  test("?dry=1 sends nothing and writes nothing", async () => {
    introPurchase(nowMs + 3 * DAY);
    const r = await post("renewal-notices", SECRET, "?dry=1");
    expect(r.body).toMatchObject({ dry: true, would_send: 1, sent: 0 });
    expect(sent.length).toBe(0);
    expect(db.tables.notices.length).toBe(0);
  });
});

// ─── Notice text ──────────────────────────────────────────────────────────────

describe("intro renewal notice text", () => {
  const now = new Date(Date.UTC(2027, 0, 12, 18)); // Tue 2027-01-12 10:00 PT
  test("names the renewal day, the full price, the credits, the annual switch and the cancel path", () => {
    const m = buildIntroRenewalNotice({ renewsAt: new Date(Date.UTC(2027, 0, 15, 18)), bankedCredits: 41, now });
    expect(m.subject).toBe("Your Stagewell intro month ends on Friday");
    expect(m.text).toContain("After that it's $19/month, with 50 new stagings and your 41 banked ones.");
    // 12 × $19 − $119.99 = $108.01 → "$108" (the strategy doc's "$109" was a rounding slip; the copy must not overstate the saving)
    expect(m.text).toContain("switch to annual ($119.99/year, saves $108)");
    expect(m.text).toContain("Settings › Apple Account › Subscriptions");
    expect(m.text).toContain("§17602");
    expect(m.html).toContain("<p>Your Stagewell intro month ends on Friday.</p>");
    expect(m.html).not.toMatch(/<img|<script/);
  });
  test("zero banked credits drops the banked clause; one credit is singular", () => {
    expect(buildIntroRenewalNotice({ renewsAt: new Date(Date.UTC(2027, 0, 15, 18)), bankedCredits: 0, now }).text).toContain("with 50 new stagings.");
    expect(buildIntroRenewalNotice({ renewsAt: new Date(Date.UTC(2027, 0, 15, 18)), bankedCredits: 1, now }).text).toContain("your 1 banked one.");
  });
  test("a renewal more than a week out is written as a date", () => {
    expect(describeRenewalDay(new Date(Date.UTC(2027, 1, 20, 18)), now)).toBe("on 20 February");
    expect(describeRenewalDay(new Date(Date.UTC(2027, 0, 15, 18)), now)).toBe("on Friday");
  });
});
