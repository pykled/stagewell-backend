import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  authorized,
  createRevenuecatWebhookRouter,
  packCreditsFromProductId,
  TIER_CAP,
  tierFromProductId,
  type RCEvent,
} from "./routes/webhook-revenuecat";

const SECRET = "test_secret_value_1234567890abc";
const USER = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
const ANON = "$RCAnonymousID:2a6059a728004b34ae2ff93c848137df";
const DAY = 86_400_000;

type Row = Record<string, any>;
type Rpc = { name: string; args: Row };

/** In-memory stand-in for the slice of supabase-js the handler uses. */
class FakeDb {
  tables: { webhook_events: Row[]; profiles: Row[]; subscription_claims: Row[] } = { webhook_events: [], profiles: [], subscription_claims: [] };
  rpcs: Rpc[] = [];
  rpcError: Record<string, { code: string; message: string } | undefined> = {};
  insertError: { code: string; message: string } | null = null;
  selectError: { table: string; code: string; message: string; details?: string } | null = null;
  /** Fails the next upsert on the named table once (simulates a transient write failure). */
  upsertErrorOnce: { table: string; code: string; message: string; details?: string } | null = null;
  upserts: Array<{ table: string; rows: Row[]; ignoreDuplicates: boolean }> = [];
  /** auth.users stand-in for the sandbox tester allowlist (email entries). */
  users: Record<string, { email: string | null }> = {};
  userLookups = 0;

  client(): SupabaseClient {
    const db = this;
    return {
      auth: { admin: { async getUserById(id: string) {
        db.userLookups += 1;
        const u = db.users[id];
        return u ? { data: { user: { id, email: u.email } }, error: null } : { data: { user: null }, error: { message: "User not found" } };
      } } },
      from(table: string) {
        return new Query(db, table);
      },
      async rpc(name: string, args: Row) {
        db.rpcs.push({ name, args });
        const err = db.rpcError[name];
        if (err) return { data: null, error: err };
        return { data: { granted: true }, error: null };
      },
    } as unknown as SupabaseClient;
  }

  profile(id: string) {
    return this.tables.profiles.find((r) => r.user_id === id);
  }
  event(id: string) {
    return this.tables.webhook_events.find((r) => r.event_id === id);
  }
}

class Query {
  private filters: Array<(r: Row) => boolean> = [];
  private op: "select" | "update" | "insert" | "upsert" = "select";
  private patch: Row = {};
  private row: Row | null = null;
  private rowsIn: Row[] = [];
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  constructor(private db: FakeDb, private table: string) {}
  select() { this.op = "select"; return this; }
  insert(row: Row) { this.op = "insert"; this.row = row; return this; }
  upsert(rows: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
    this.op = "upsert"; this.rowsIn = Array.isArray(rows) ? rows : [rows]; this.upsertOpts = opts; return this;
  }
  update(patch: Row) { this.op = "update"; this.patch = patch; return this; }
  eq(k: string, v: unknown) { this.filters.push((r) => r[k] === v); return this; }
  in(k: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[k])); return this; }
  private get t(): Row[] { return (this.db.tables as Record<string, Row[]>)[this.table] ?? []; }
  private rows() { return this.t.filter((r) => this.filters.every((f) => f(r))); }
  async maybeSingle() { return { data: this.rows()[0] ?? null, error: null }; }
  then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
    try {
      resolve(this.exec());
    } catch (e) {
      reject?.(e);
    }
  }
  private exec() {
    const t = this.t;
    if (this.op === "insert") {
      if (this.db.insertError) return { error: this.db.insertError };
      if (this.table === "webhook_events" && t.some((r) => r.event_id === this.row!.event_id)) {
        return { error: { code: "23505", message: "duplicate key" } };
      }
      if (this.row!.user_id !== null && this.row!.user_id !== undefined && !/^[0-9a-f-]{36}$/i.test(this.row!.user_id)) {
        return { error: { code: "22P02", message: "invalid input syntax for type uuid" } };
      }
      t.push({ error: null, ...this.row });
      return { error: null };
    }
    if (this.op === "update") {
      for (const r of this.rows()) Object.assign(r, this.patch);
      return { error: null };
    }
    if (this.op === "upsert") {
      this.db.upserts.push({ table: this.table, rows: this.rowsIn, ignoreDuplicates: Boolean(this.upsertOpts.ignoreDuplicates) });
      if (this.db.upsertErrorOnce && this.db.upsertErrorOnce.table === this.table) {
        const { code, message, details } = this.db.upsertErrorOnce;
        this.db.upsertErrorOnce = null;
        return { error: { code, message, details } };
      }
      const key = this.upsertOpts.onConflict ?? "id";
      for (const row of this.rowsIn) {
        const existing = t.find((r) => r[key] === row[key]);
        if (existing) {
          if (!this.upsertOpts.ignoreDuplicates) Object.assign(existing, row);
        } else {
          t.push({ ...row });
        }
      }
      return { error: null };
    }
    if (this.db.selectError && this.db.selectError.table === this.table) {
      const { code, message, details } = this.db.selectError;
      return { data: null, error: { code, message, details } };
    }
    return { data: this.rows(), error: null };
  }
}

let db: FakeDb;
let sandbox = false;
let testers: string[] = [];
let secret: string | undefined = SECRET;
let production = true;
let app: Hono;
let logSpies: Array<ReturnType<typeof spyOn>> = [];
let logged: string[] = [];

beforeEach(() => {
  db = new FakeDb();
  sandbox = false;
  testers = [];
  secret = SECRET;
  production = true;
  app = new Hono();
  app.route(
    "/api/webhooks/revenuecat",
    createRevenuecatWebhookRouter({
      getSupabase: () => db.client(),
      getSecret: () => secret,
      processSandbox: () => sandbox,
      sandboxTesters: () => testers,
      isProduction: () => production,
    }),
  );
  logged = [];
  logSpies = (["log", "warn", "error"] as const).map((m) =>
    spyOn(console, m).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); }),
  );
});
afterEach(() => logSpies.forEach((s) => s.mockRestore()));

let seq = 0;
function ev(over: Partial<RCEvent> = {}): RCEvent {
  return {
    id: `evt_${++seq}`,
    type: "INITIAL_PURCHASE",
    app_user_id: USER,
    original_app_user_id: USER,
    aliases: [USER],
    product_id: "professional_monthly_19",
    expiration_at_ms: Date.now() + 30 * DAY,
    event_timestamp_ms: Date.now(),
    environment: "PRODUCTION",
    store: "APP_STORE",
    ...over,
  };
}

async function post(event: unknown, auth: string | null = SECRET) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth !== null) headers.authorization = auth;
  const res = await app.fetch(new Request("http://localhost/api/webhooks/revenuecat", {
    method: "POST", headers, body: typeof event === "string" ? event : JSON.stringify({ api_version: "1.0", event }),
  }));
  return { status: res.status, body: (await res.json()) as Row };
}

function seedProfile(over: Row = {}) {
  db.tables.profiles.push({ user_id: USER, plan: "free", subscription_expires_at: null, subscription_updated_at: null, ...over });
}

describe("helpers", () => {
  test("tierFromProductId uses the explicit table and refuses unknown products", () => {
    expect(tierFromProductId("professional_monthly_19")).toBe("professional");
    expect(tierFromProductId("scale_monthly_39")).toBe("scale");
    expect(tierFromProductId("unlimited_monthly_99")).toBe("unlimited");
    expect(tierFromProductId("professional_annual_119")).toBe("professional"); // 1.0.20 annual Pro, same tier
    expect(tierFromProductId("credits_10")).toBeNull();
    expect(tierFromProductId("something_else")).toBeNull();
    expect(tierFromProductId(null)).toBeNull();
  });
  test("pack credits come from the product definitions", () => {
    expect(packCreditsFromProductId("credits_10")).toBe(10);   // Listing Kit
    expect(packCreditsFromProductId("credits_25")).toBe(25);   // Top-up (Settings only)
    expect(packCreditsFromProductId("credits_50")).toBe(50);   // dropped from the offering in 1.0.19; stored purchases still grant
    expect(packCreditsFromProductId("credits_pack_20")).toBe(20);
    expect(packCreditsFromProductId("credits_999")).toBeNull();
  });
  test("TIER_CAP is the bank cap (3 × monthly) and free is 5 lifetime (1.0.20 pricing v3)", () => {
    // Must mirror server_grant_subscription_credits in 20261220_pricing_v3.sql:
    // professional 50/150, scale 150/450, unlimited ("Brokerage") 500/1500, free 5. No tier is uncapped.
    expect(TIER_CAP).toEqual({ free: 5, professional: 150, scale: 450, unlimited: 1500 });
    for (const v of Object.values(TIER_CAP)) expect(typeof v).toBe("number");
  });
  test("authorized accepts raw and Bearer, rejects everything else", () => {
    expect(authorized(SECRET, SECRET)).toBe(true);
    expect(authorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(authorized(`bearer  ${SECRET}`, SECRET)).toBe(true);
    expect(authorized(undefined, SECRET)).toBe(false);
    expect(authorized("", SECRET)).toBe(false);
    expect(authorized(SECRET.slice(0, -1), SECRET)).toBe(false);
    expect(authorized(`${SECRET}x`, SECRET)).toBe(false);
    expect(authorized("Bearer", SECRET)).toBe(false);
  });
});

describe("auth", () => {
  test("missing or wrong Authorization → 401, nothing written", async () => {
    expect((await post(ev(), null)).status).toBe(401);
    expect((await post(ev(), "wrong")).status).toBe(401);
    expect(db.tables.webhook_events.length).toBe(0);
  });
  test("Bearer form is accepted", async () => {
    seedProfile();
    expect((await post(ev(), `Bearer ${SECRET}`)).status).toBe(200);
  });
  test("secret unset in production → 503; in dev → processed", async () => {
    secret = undefined;
    expect((await post(ev())).status).toBe(503);
    production = false;
    seedProfile();
    expect((await post(ev(), null)).status).toBe(200);
  });
  test("secret never appears in logs", async () => {
    await post(ev(), "wrong");
    seedProfile();
    await post(ev());
    expect(logged.join("\n")).not.toContain(SECRET);
  });
});

describe("validation", () => {
  test("bad JSON → 400; missing id/type → 400", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ type: "RENEWAL" })).status).toBe(400);
    expect((await post({ id: "x" })).status).toBe(400);
    expect((await post({ id: 5, type: "RENEWAL" })).status).toBe(400);
  });
  test("TEST / SUBSCRIPTION_EXTENDED are acknowledged without DB writes", async () => {
    for (const type of ["TEST", "SUBSCRIPTION_EXTENDED"]) {
      const r = await post(ev({ type }));
      expect(r.status).toBe(200);
      expect(r.body.skipped).toBe(true);
    }
    expect(db.tables.webhook_events.length).toBe(0);
  });
});

describe("subscription lifecycle", () => {
  test("INITIAL_PURCHASE sets plan + expiry and grants credits", async () => {
    seedProfile();
    const e = ev();
    const r = await post(e);
    expect(r).toEqual({ status: 200, body: { ok: true, outcome: "active" } });
    const p = db.profile(USER)!;
    expect(p.plan).toBe("professional");
    expect(p.subscription_product_id).toBe("professional_monthly_19");
    expect(p.subscription_expires_at).toBe(new Date(e.expiration_at_ms!).toISOString());
    expect(p.subscription_will_renew).toBe(true);
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: e.id } }]);
    expect(db.event(e.id)!.error).toBeNull();
  });

  test("duplicate delivery is a no-op", async () => {
    seedProfile();
    const e = ev();
    await post(e);
    const again = await post(e);
    expect(again.body.duplicate).toBe(true);
    expect(db.rpcs.length).toBe(1);
    expect(db.tables.webhook_events.length).toBe(1);
  });

  test("a previously failed event is re-processed on redelivery", async () => {
    seedProfile();
    const e = ev();
    db.rpcError.server_grant_subscription_credits = { code: "XX000", message: "boom" };
    expect((await post(e)).status).toBe(500);
    expect(db.event(e.id)!.error).toContain("grant_subscription_credits failed: code=XX000");
    expect(db.event(e.id)!.error).not.toContain("boom"); // raw DB text is never stored (LOW-3)
    db.rpcError.server_grant_subscription_credits = undefined;
    const r = await post(e);
    expect(r.status).toBe(200);
    expect(db.event(e.id)!.error).toBeNull();
  });

  // Honest rollover: a downgrade clamps to the lower plan's BANK cap
  // (1.0.20: 3 × monthly = 150 / 450 / 1500), never to a top-up target, so banked
  // credits survive a downgrade up to what the new plan could ever hold.
  test("RENEWAL downgrade Scale→Professional clamps to the 150-credit bank cap", async () => {
    seedProfile({ plan: "scale", subscription_product_id: "scale_monthly_39", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e = ev({ type: "RENEWAL" });
    await post(e);
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.rpcs.map((x) => x.name)).toEqual(["server_grant_subscription_credits", "clamp_credits_to_cap"]);
    expect(db.rpcs[1]?.args).toEqual({ p_user_id: USER, p_cap: 150, p_request_id: `downgrade_clamp:${e.id}` });
  });

  test("RENEWAL downgrade Unlimited→Professional clamps to 150, Unlimited→Scale to 450", async () => {
    seedProfile({ plan: "unlimited", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e1 = ev({ type: "RENEWAL", product_id: "professional_monthly_19" });
    await post(e1);
    expect(db.rpcs.at(-1)?.args).toEqual({ p_user_id: USER, p_cap: 150, p_request_id: `downgrade_clamp:${e1.id}` });

    db.tables.profiles = [];
    seedProfile({ plan: "unlimited", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e2 = ev({ type: "RENEWAL", product_id: "scale_monthly_39" });
    await post(e2);
    expect(db.rpcs.at(-1)?.args).toEqual({ p_user_id: USER, p_cap: 450, p_request_id: `downgrade_clamp:${e2.id}` });
  });

  // 1.0.20 subscription-only pricing (docs/SUBSCRIPTION_OFFER_STRATEGY_2026-12-14.md §4.2 item 5, §4.4)
  test("an INTRO-period INITIAL_PURCHASE ($4.99 first month) grants exactly like NORMAL: one grant RPC, same key", async () => {
    seedProfile();
    const e = ev({ period_type: "INTRO" });
    const r = await post(e);
    expect(r).toEqual({ status: 200, body: { ok: true, outcome: "active" } });
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: e.id } }]);
    expect(logged.join("\n")).toContain('"period":"INTRO"');
  });

  test("annual Pro INITIAL_PURCHASE: plan professional, product professional_annual_119, one grant (the cron does months 2..12)", async () => {
    seedProfile();
    const e = ev({ product_id: "professional_annual_119", expiration_at_ms: Date.now() + 365 * DAY });
    expect((await post(e)).body.outcome).toBe("active");
    const p = db.profile(USER)!;
    expect(p.plan).toBe("professional");
    expect(p.subscription_product_id).toBe("professional_annual_119");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: e.id } }]);
    expect(db.rpcs.map((x) => x.name)).not.toContain("clamp_credits_to_cap");
  });

  test("monthly→annual crossgrade: PRODUCT_CHANGE is deferred (same tier, no grant); the RENEWAL that carries the annual product grants and re-points the product", async () => {
    seedProfile({ plan: "professional", subscription_product_id: "professional_monthly_19", subscription_expires_at: new Date(Date.now() + 10 * DAY).toISOString() });
    const change = ev({ type: "PRODUCT_CHANGE", product_id: "professional_monthly_19", new_product_id: "professional_annual_119" });
    expect((await post(change)).body.outcome).toBe("change_deferred");
    expect(db.rpcs.length).toBe(0);
    expect(db.profile(USER)!.subscription_product_id).toBe("professional_monthly_19");
    const renew = ev({ type: "RENEWAL", product_id: "professional_annual_119", expiration_at_ms: Date.now() + 375 * DAY });
    expect((await post(renew)).body.outcome).toBe("active");
    expect(db.profile(USER)!.subscription_product_id).toBe("professional_annual_119");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: renew.id } }]);
    expect(db.rpcs.map((x) => x.name)).not.toContain("clamp_credits_to_cap"); // same tier: never a clamp
  });

  test("legacy packs still grant server-side after leaving the paywall (credits_10 / credits_25 purchases made before 1.0.20)", async () => {
    seedProfile();
    for (const [product, credits] of [["credits_10", 10], ["credits_25", 25]] as const) {
      db.rpcs = [];
      const e = ev({ type: "NON_RENEWING_PURCHASE", product_id: product });
      expect((await post(e)).body.outcome).toBe("pack");
      expect(db.rpcs).toEqual([{ name: "grant_credit_pack", args: { p_user_id: USER, p_credits: credits, p_event_id: e.id, p_product_id: product } }]);
    }
  });

  test("the legacy unlimited SKU still grants as plan 'unlimited' (the server maps it to 400/800); no clamp on renewal or upgrade", async () => {
    seedProfile({ plan: "unlimited", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e = ev({ type: "RENEWAL", product_id: "unlimited_monthly_99" });
    await post(e);
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "unlimited", p_event_id: e.id } }]);

    db.tables.profiles = [];
    seedProfile({ plan: "professional", subscription_expires_at: new Date(Date.now() + 10 * DAY).toISOString() });
    const up = ev({ type: "PRODUCT_CHANGE", product_id: "professional_monthly_19", new_product_id: "unlimited_monthly_99", expiration_at_ms: Date.now() + 40 * DAY });
    expect((await post(up)).body.outcome).toBe("upgraded");
    expect(db.rpcs.map((x) => x.name)).not.toContain("clamp_credits_to_cap");
  });

  test("out-of-order: older RENEWAL after a newer one does not overwrite", async () => {
    seedProfile();
    const newer = ev({ type: "RENEWAL", product_id: "scale_monthly_39", expiration_at_ms: Date.now() + 60 * DAY });
    const older = ev({ type: "RENEWAL", product_id: "professional_monthly_19", expiration_at_ms: Date.now() + 30 * DAY });
    await post(newer);
    const r = await post(older);
    expect(r.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("scale");
    expect(db.rpcs.filter((x) => x.name === "clamp_credits_to_cap").length).toBe(0);
  });

  test("out-of-order: EXPIRATION of an old period after a renewal is ignored", async () => {
    seedProfile();
    const renew = ev({ type: "RENEWAL", expiration_at_ms: Date.now() + 30 * DAY });
    const oldExp = ev({ type: "EXPIRATION", expiration_at_ms: Date.now() - DAY });
    await post(renew);
    const r = await post(oldExp);
    expect(r.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.rpcs.some((x) => x.name === "clamp_credits_to_free_tier")).toBe(false);
  });

  test("EXPIRATION downgrades to free and a late RENEWAL for that period cannot resurrect it", async () => {
    const exp = Date.now() - 1000;
    seedProfile({ plan: "professional", subscription_expires_at: new Date(exp).toISOString() });
    const e = ev({ type: "EXPIRATION", expiration_at_ms: exp });
    expect((await post(e)).body.outcome).toBe("expired");
    const p = db.profile(USER)!;
    expect(p.plan).toBe("free");
    expect(p.subscription_will_renew).toBe(false);
    expect(db.rpcs).toEqual([{ name: "clamp_credits_to_free_tier", args: { p_user_id: USER, p_request_id: `downgrade_clamp:${e.id}` } }]);
    const late = await post(ev({ type: "RENEWAL", expiration_at_ms: exp }));
    expect(late.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("free");
  });

  test("EXPIRATION when client set plan without expiry still downgrades", async () => {
    seedProfile({ plan: "professional" });
    await post(ev({ type: "EXPIRATION", expiration_at_ms: Date.now() - DAY }));
    expect(db.profile(USER)!.plan).toBe("free");
  });

  test("CANCELLATION / BILLING_ISSUE / UNCANCELLATION toggle will_renew only", async () => {
    seedProfile({ plan: "scale" });
    await post(ev({ type: "CANCELLATION", event_timestamp_ms: Date.now() + 1000 }));
    expect(db.profile(USER)!.subscription_will_renew).toBe(false);
    expect(db.profile(USER)!.plan).toBe("scale");
    await post(ev({ type: "UNCANCELLATION", event_timestamp_ms: Date.now() + 2000 }));
    expect(db.profile(USER)!.subscription_will_renew).toBe(true);
    await post(ev({ type: "BILLING_ISSUE", event_timestamp_ms: Date.now() + 3000 }));
    expect(db.profile(USER)!.subscription_will_renew).toBe(false);
    expect(db.rpcs.length).toBe(0);
  });

  test("a CANCELLATION made while a RENEWAL was in retry still applies", async () => {
    seedProfile();
    await post(ev({ type: "RENEWAL", event_timestamp_ms: Date.now() - 120_000 }));
    const r = await post(ev({ type: "CANCELLATION", event_timestamp_ms: Date.now() - 60_000 }));
    expect(r.body.outcome).toBe("renew_off");
    expect(db.profile(USER)!.subscription_will_renew).toBe(false);
  });

  test("refund EXPIRATION (CUSTOMER_SUPPORT) downgrades even mid-period", async () => {
    seedProfile();
    await post(ev({ expiration_at_ms: Date.now() + 30 * DAY }));
    const r = await post(ev({ type: "EXPIRATION", expiration_at_ms: Date.now() - 1000, expiration_reason: "CUSTOMER_SUPPORT" }));
    expect(r.body.outcome).toBe("expired");
    expect(db.profile(USER)!.plan).toBe("free");
  });

  test("a retried RENEWAL for a refunded period cannot resurrect it", async () => {
    seedProfile();
    const start = Date.now() - 5 * DAY;
    const end = start + 30 * DAY;
    await post(ev({ type: "INITIAL_PURCHASE", product_id: "scale_monthly_39", purchased_at_ms: start, expiration_at_ms: end }));
    await post(ev({ type: "EXPIRATION", expiration_at_ms: Date.now() - 1000, expiration_reason: "CUSTOMER_SUPPORT" }));
    expect(db.profile(USER)!.plan).toBe("free");
    // RC payloads carry purchased_at_ms = the period start; the refunded period began before the refund.
    const late = await post(ev({ type: "RENEWAL", product_id: "scale_monthly_39", purchased_at_ms: start, expiration_at_ms: end }));
    expect(late.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("free");
    const next = await post(ev({ type: "INITIAL_PURCHASE", product_id: "scale_monthly_39", expiration_at_ms: end + 30 * DAY }));
    expect(next.body.outcome).toBe("active");
  });

  test("a malformed expiry keeps the stored expiry", async () => {
    const stored = new Date(Date.now() + 10 * DAY).toISOString();
    seedProfile({ plan: "professional", subscription_expires_at: stored });
    await post(ev({ type: "RENEWAL", expiration_at_ms: "soon" as unknown as number }));
    expect(db.profile(USER)!.subscription_expires_at).toBe(stored);
  });

  test("garbage expiration_at_ms never 500s", async () => {
    seedProfile();
    for (const bad of [1e20, -5, "soon"] as unknown[]) {
      const r = await post(ev({ type: "RENEWAL", expiration_at_ms: bad as number }));
      expect(r.status).toBe(200);
    }
    const r = await post(ev({ type: "EXPIRATION", expiration_at_ms: 1e20 }));
    expect(r.status).toBe(200);
  });

  test("non-string product_id is recorded, not a 500", async () => {
    seedProfile();
    for (const type of ["NON_RENEWING_PURCHASE", "RENEWAL"]) {
      const r = await post(ev({ type, product_id: 10 as unknown as string }));
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(false);
    }
    expect(db.rpcs.length).toBe(0);
  });

  test("PRODUCT_CHANGE: upgrade applies new_product_id, downgrade waits for RENEWAL", async () => {
    seedProfile({ plan: "professional" });
    const up = await post(ev({ type: "PRODUCT_CHANGE", product_id: "professional_monthly_19", new_product_id: "unlimited_monthly_99" }));
    expect(up.body.outcome).toBe("upgraded");
    expect(db.profile(USER)!.plan).toBe("unlimited");
    expect(db.profile(USER)!.subscription_product_id).toBe("unlimited_monthly_99");
    const down = await post(ev({ type: "PRODUCT_CHANGE", product_id: "unlimited_monthly_99", new_product_id: "scale_monthly_39" }));
    expect(down.body.outcome).toBe("change_deferred");
    expect(db.profile(USER)!.plan).toBe("unlimited");
    expect(db.rpcs.some((x) => x.name.startsWith("clamp"))).toBe(false);
  });

  test("unknown subscription product is recorded, plan untouched, no retry", async () => {
    seedProfile();
    const e = ev({ product_id: "mystery_annual" });
    const r = await post(e);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(db.profile(USER)!.plan).toBe("free");
    expect(db.event(e.id)!.error).toBe("unknown_product:mystery_annual");
  });
});

describe("credit packs", () => {
  test("NON_RENEWING_PURCHASE grants the pack amount via grant_credit_pack", async () => {
    seedProfile();
    const e = ev({ type: "NON_RENEWING_PURCHASE", product_id: "credits_25", expiration_at_ms: null });
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "pack" });
    expect(db.rpcs).toEqual([{ name: "grant_credit_pack", args: { p_user_id: USER, p_credits: 25, p_event_id: e.id, p_product_id: "credits_25" } }]);
    expect(db.profile(USER)!.plan).toBe("free");
  });
  test("unknown pack product is recorded without a grant", async () => {
    seedProfile();
    const e = ev({ type: "NON_RENEWING_PURCHASE", product_id: "credits_1000" });
    expect((await post(e)).body.ok).toBe(false);
    expect(db.rpcs.length).toBe(0);
    expect(db.event(e.id)!.error).toBe("unknown_pack_product:credits_1000");
  });
});

describe("user resolution", () => {
  test("$RCAnonymousID with a UUID alias resolves to that user", async () => {
    seedProfile();
    const e = ev({ type: "RENEWAL", app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON, USER] });
    const r = await post(e);
    expect(r.body.ok).toBe(true);
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.event(e.id)!.user_id).toBe(USER);
  });

  test("$RCAnonymousID with a subscription_claims row resolves via the claim", async () => {
    seedProfile();
    db.tables.subscription_claims.push({ rc_app_user_id: ANON, supabase_user_id: USER });
    const e = ev({ type: "RENEWAL", app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON] });
    expect((await post(e)).body.ok).toBe(true);
    expect(db.profile(USER)!.plan).toBe("professional");
  });

  test("unclaimed $RCAnonymousID is recorded, 200, no mutation", async () => {
    seedProfile();
    const e = ev({ type: "RENEWAL", app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON] });
    const r = await post(e);
    expect(r).toEqual({ status: 200, body: { ok: false, reason: "unresolved_user" } });
    expect(db.event(e.id)!.error).toBe("unresolved_user:anonymous_unclaimed");
    expect(db.event(e.id)!.user_id).toBeNull();
    expect(db.rpcs.length).toBe(0);
  });

  test("missing app_user_id is recorded, not a 400/500", async () => {
    const e = ev({ app_user_id: undefined, original_app_user_id: undefined, aliases: undefined });
    const r = await post(e);
    expect(r.status).toBe(200);
    expect(db.event(e.id)!.error).toBe("unresolved_user:no_user_id");
  });

  test("prefers the alias that has a profile row", async () => {
    seedProfile();
    const e = ev({ app_user_id: OTHER, original_app_user_id: OTHER, aliases: [OTHER, USER] });
    await post(e);
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.event(e.id)!.user_id).toBe(USER);
  });

  test("anonymous ids are not logged in full", async () => {
    await post(ev({ app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON] }));
    expect(logged.join("\n")).not.toContain("2a6059a728004b34ae2ff93c848137df");
  });
});

describe("deleted / ambiguous users", () => {
  test("UUID with no profile (deleted account) → 200 recorded, no RPC, no FK write", async () => {
    const e = ev({ app_user_id: OTHER, original_app_user_id: OTHER, aliases: [OTHER] });
    const r = await post(e);
    expect(r).toEqual({ status: 200, body: { ok: false, reason: "unresolved_user" } });
    expect(db.event(e.id)!.error).toBe("unresolved_user:no_profile");
    expect(db.event(e.id)!.user_id).toBeNull();
    expect(db.rpcs.length).toBe(0);
  });
  test("$RCAnonymousID aliased to a deleted account → 200 recorded", async () => {
    const e = ev({ app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON, OTHER] });
    expect((await post(e)).status).toBe(200);
    expect(db.event(e.id)!.error).toBe("unresolved_user:no_profile");
  });
  test("two aliased accounts with profiles and an anonymous app_user_id → ambiguous", async () => {
    seedProfile();
    db.tables.profiles.push({ user_id: OTHER, plan: "free", subscription_expires_at: null });
    const e = ev({ app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON, OTHER, USER] });
    expect((await post(e)).body.reason).toBe("unresolved_user");
    expect(db.event(e.id)!.error).toBe("unresolved_user:ambiguous_alias");
    expect(db.rpcs.length).toBe(0);
  });
  test("app_user_id with a profile wins over other aliased accounts", async () => {
    seedProfile();
    db.tables.profiles.push({ user_id: OTHER, plan: "free", subscription_expires_at: null });
    await post(ev({ app_user_id: USER, aliases: [OTHER, USER] }));
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.profile(OTHER)!.plan).toBe("free");
  });
  test("uppercase UUID resolves to the lowercase profile", async () => {
    seedProfile();
    await post(ev({ app_user_id: USER.toUpperCase(), original_app_user_id: null, aliases: null }));
    expect(db.profile(USER)!.plan).toBe("professional");
  });
});

describe("environments", () => {
  test("SANDBOX is recorded but never mutates by default", async () => {
    seedProfile();
    const e = ev({ environment: "SANDBOX" });
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, sandbox: true });
    expect(db.event(e.id)!.environment).toBe("SANDBOX");
    expect(db.profile(USER)!.plan).toBe("free");
    expect(db.rpcs.length).toBe(0);
  });
  test("SANDBOX mutates when REVENUECAT_PROCESS_SANDBOX is on", async () => {
    sandbox = true;
    seedProfile();
    await post(ev({ environment: "SANDBOX" }));
    expect(db.profile(USER)!.plan).toBe("professional");
  });
  test("missing or odd environment is treated as sandbox", async () => {
    seedProfile();
    for (const environment of [undefined, "sandbox", "production", "STAGING"]) {
      const r = await post(ev({ environment: environment as RCEvent["environment"] }));
      expect(r.body.sandbox).toBe(true);
    }
    expect(db.profile(USER)!.plan).toBe("free");
  });
  test("oversized body → 4xx without a DB write (413 when content-length is sent)", async () => {
    const body = JSON.stringify({ event: { ...ev(), pad: "x".repeat(300 * 1024) } });
    const send = (headers: Record<string, string>) => app.fetch(new Request("http://localhost/api/webhooks/revenuecat", {
      method: "POST", headers: { "content-type": "application/json", authorization: SECRET, ...headers }, body,
    }));
    expect((await send({ "content-length": String(body.length) })).status).toBe(413);
    const streamed = (await send({})).status;
    expect(streamed === 400 || streamed === 413).toBe(true);
    expect(db.tables.webhook_events.length).toBe(0);
  });
  test("insert failure other than duplicate → 500 so RC retries", async () => {
    db.insertError = { code: "08006", message: "connection failure" };
    expect((await post(ev())).status).toBe(500);
  });
});

// ─── Claim gap (audit 2026-11-05 H1) ─────────────────────────────────────────

const ANON2 = "$RCAnonymousID:606c62b3e26742cb8c074c6a3470bb6f";

function transfer(from: unknown, to: unknown, over: Partial<RCEvent> = {}): RCEvent {
  return {
    id: `evt_${++seq}`,
    type: "TRANSFER",
    store: "APP_STORE",
    environment: "PRODUCTION",
    event_timestamp_ms: Date.now(),
    transferred_from: from as string[],
    transferred_to: to as string[],
    ...over,
  };
}

function seedPaid(userId: string, over: Row = {}) {
  db.tables.profiles.push({
    user_id: userId, plan: "professional", subscription_product_id: "professional_monthly_19",
    subscription_expires_at: new Date(Date.now() + 20 * DAY).toISOString(), subscription_will_renew: true,
    subscription_updated_at: null, ...over,
  });
}

const claims = () => db.tables.subscription_claims.map((r) => `${r.rc_app_user_id}→${r.supabase_user_id}`).sort();

/** Snapshot of every profile row (deep copy) so a test can prove a TRANSFER changed nothing. */
const profilesSnapshot = () => JSON.parse(JSON.stringify(db.tables.profiles));

describe("TRANSFER (Option A: records claims only, never touches plan state)", () => {
  test("anonymous → signed-in user records a claim, no plan/credit change", async () => {
    seedProfile();
    const e = transfer([ANON2], [USER]);
    const r = await post(e);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, outcome: "transfer_linked", linked: 1 });
    expect(claims()).toEqual([`${ANON2}→${USER}`]);
    expect(db.event(e.id)!.user_id).toBe(USER);
    expect(db.event(e.id)!.error).toBeNull();
    expect(db.profile(USER)!.plan).toBe("free");
    expect(db.rpcs.length).toBe(0);
  });

  test("duplicate delivery is a no-op", async () => {
    seedProfile();
    const e = transfer([ANON2], [USER]);
    await post(e);
    const r = await post(e);
    expect(r.body.duplicate).toBe(true);
    expect(claims()).toEqual([`${ANON2}→${USER}`]);
  });

  test("destination UUID without a profile is recorded, nothing written", async () => {
    const e = transfer([ANON2], [USER]);
    const r = await post(e);
    expect(r).toEqual({ status: 200, body: { ok: false, reason: "transfer_destination_unresolved" } });
    expect(db.event(e.id)!.error).toBe("transfer_destination_unresolved:no_profile");
    expect(claims()).toEqual([]);
  });

  test("destination is an unclaimed anonymous id → recorded, source untouched", async () => {
    seedPaid(OTHER);
    const e = transfer([OTHER], [ANON2]);
    const r = await post(e);
    expect(r.body).toEqual({ ok: false, reason: "transfer_destination_unresolved" });
    expect(db.event(e.id)!.error).toBe("transfer_destination_unresolved:anonymous_unclaimed");
    expect(db.profile(OTHER)!.plan).toBe("professional");
    expect(db.rpcs.length).toBe(0);
  });

  test("a TRANSFER never changes plan, expiry, will_renew or credits for anyone", async () => {
    // Every combination the old handler used to act on: live paid source, expired source,
    // destination below / above the source, claimed and unclaimed anonymous sources.
    const live = new Date(Date.now() + 20 * DAY).toISOString();
    seedPaid(OTHER, { plan: "scale", subscription_product_id: "scale_monthly_39", subscription_expires_at: live });
    seedPaid(USER, { plan: "unlimited", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() + 5 * DAY).toISOString() });
    const THIRD = "77777777-6666-4555-8444-333333333333";
    seedPaid(THIRD, { subscription_expires_at: new Date(Date.now() - DAY).toISOString() }); // expired source
    const before = profilesSnapshot();
    for (const e of [
      transfer([OTHER], [USER]),            // live Scale source → Unlimited destination
      transfer([USER], [OTHER]),            // live Unlimited source → Scale destination (would have been "moved")
      transfer([THIRD], [USER]),            // expired source
      transfer([ANON2], [OTHER]),           // unclaimed anonymous source → paid destination
      transfer([ANON2, THIRD], [OTHER]),    // mixed
    ]) {
      const r = await post(e);
      expect(r.status).toBe(200);
    }
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
    expect(db.upserts.every((u) => u.table === "subscription_claims")).toBe(true);
  });

  test("UUID → UUID transfer changes nothing: no claim rows, no profile writes", async () => {
    seedPaid(OTHER, { plan: "scale", subscription_product_id: "scale_monthly_39" });
    seedProfile();
    const before = profilesSnapshot();
    const e = transfer([OTHER], [USER]);
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "transfer_noop", linked: 0 });
    expect(claims()).toEqual([]);
    expect(db.tables.profiles).toEqual(before);
    expect(db.upserts).toEqual([]);
    expect(db.event(e.id)!.user_id).toBe(USER);
  });

  test("an anonymous id already claimed by another account is never re-pointed: claim_conflict, nothing written", async () => {
    const expiry = new Date(Date.now() + 20 * DAY).toISOString();
    seedPaid(OTHER, { subscription_expires_at: expiry });
    seedProfile(); // USER free
    db.tables.subscription_claims.push({ rc_app_user_id: ANON2, supabase_user_id: OTHER });
    const before = profilesSnapshot();
    const e = transfer([ANON2], [USER]);
    const r = await post(e);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: false, reason: "claim_conflict" });
    expect(claims()).toEqual([`${ANON2}→${OTHER}`]);
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
    expect(db.upserts).toEqual([]);
    expect(db.event(e.id)!.error).toBe("claim_conflict");
    expect(db.event(e.id)!.user_id).toBe(USER);
    const out = logged.join("\n");
    expect(out).toContain('"step":"claim_conflict"');
    expect(out).toContain('"path":"transfer"');
    expect(out).not.toContain("606c62b3e26742cb8c074c6a3470bb6f");
    expect(out).toMatch(/"owners":\["uuid:99999999"\]/);
  });

  test("anonymous ids of a source that belongs to another signed-in user are not claimed for the destination", async () => {
    // The source customer carries OTHER's UUID, so its anonymous ids are OTHER's devices.
    seedPaid(OTHER);
    seedProfile();
    const e = transfer([OTHER, ANON2], [USER]);
    const r = await post(e);
    expect(r.body).toEqual({ ok: false, reason: "claim_conflict" });
    expect(claims()).toEqual([]);
    expect(db.upserts).toEqual([]);
    expect(db.profile(OTHER)!.plan).toBe("professional");
    expect(logged.join("\n")).toMatch(/"source_users":\["uuid:99999999"\]/);
  });

  test("a source UUID with no profile (deleted account) does not block claiming its anonymous ids", async () => {
    seedProfile();
    const e = transfer([OTHER, ANON2], [USER]); // OTHER has no profiles row
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "transfer_linked", linked: 1 });
    expect(claims()).toEqual([`${ANON2}→${USER}`]);
  });

  test("the claim write is a single ON CONFLICT DO NOTHING upsert (first claim wins under a race)", async () => {
    seedProfile();
    await post(transfer([ANON2, ANON], [USER]));
    expect(db.upserts).toEqual([{
      table: "subscription_claims", ignoreDuplicates: true,
      rows: [{ rc_app_user_id: ANON2, supabase_user_id: USER }, { rc_app_user_id: ANON, supabase_user_id: USER }],
    }]);
  });

  test("source and destination resolving to the same user is a no-op", async () => {
    seedPaid(USER);
    db.tables.subscription_claims.push({ rc_app_user_id: ANON2, supabase_user_id: USER });
    const e = transfer([ANON2], [USER]);
    expect((await post(e)).body).toEqual({ ok: true, outcome: "transfer_noop", linked: 0 });
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.rpcs.length).toBe(0);
    expect(db.upserts).toEqual([]);
  });

  test("retry safety: a failed claim write is a 500 with no partial state, and RC's redelivery completes it", async () => {
    seedPaid(OTHER);
    seedProfile();
    const before = profilesSnapshot();
    const e = transfer([ANON2, ANON], [USER]);
    db.upsertErrorOnce = { table: "subscription_claims", code: "57014", message: "canceling statement due to statement timeout", details: "Key (rc_app_user_id)=($RCAnonymousID:606c62b3e26742cb8c074c6a3470bb6f)" };
    const r1 = await post(e);
    expect(r1.status).toBe(500);
    expect(claims()).toEqual([]);                       // nothing half-written
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
    expect(db.event(e.id)!.error).toBe("transfer_claims failed: code=57014 fp=" + db.event(e.id)!.error.split("fp=")[1]);
    expect(db.event(e.id)!.error).not.toContain("606c62b3");
    expect(logged.join("\n")).not.toContain("606c62b3e26742cb8c074c6a3470bb6f");
    // RC retries the same event id.
    const r2 = await post(e);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({ ok: true, outcome: "transfer_linked", linked: 2 });
    expect(claims()).toEqual([`${ANON2}→${USER}`, `${ANON}→${USER}`].sort());
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
    expect(db.event(e.id)!.error).toBeNull();
    expect(db.event(e.id)!.user_id).toBe(USER);
  });

  test("replaying a processed transfer after a recorded failure writes nothing twice", async () => {
    seedPaid(OTHER);
    seedProfile();
    const e = transfer([ANON2], [USER]);
    await post(e);
    db.event(e.id)!.error = "simulated";
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "transfer_noop", linked: 0 });
    expect(claims()).toEqual([`${ANON2}→${USER}`]);
    expect(db.rpcs).toEqual([]);
    expect(db.profile(OTHER)!.plan).toBe("professional");
    expect(db.profile(USER)!.plan).toBe("free");
  });

  test("malformed transferred_from / transferred_to is recorded, not a 500", async () => {
    seedProfile();
    for (const [from, to] of [[null, [USER]], ["x", [USER]], [[ANON2], "y"], [[ANON2], []]]) {
      const e = transfer(from, to);
      const r = await post(e);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: false, reason: "transfer_malformed" });
      expect(db.event(e.id)!.error).toBe("transfer_malformed");
    }
    expect(claims()).toEqual([]);
  });

  test("ambiguous destination (two profiles) is recorded, nothing written", async () => {
    seedProfile();
    seedProfile({ user_id: OTHER });
    const e = transfer([ANON2], [USER, OTHER]);
    expect((await post(e)).body).toEqual({ ok: false, reason: "transfer_destination_unresolved" });
    expect(db.event(e.id)!.error).toBe("transfer_destination_unresolved:ambiguous_alias");
    expect(claims()).toEqual([]);
  });

  test("SANDBOX transfer is recorded only", async () => {
    seedProfile();
    const e = transfer([ANON2], [USER], { environment: "SANDBOX" });
    expect((await post(e)).body.sandbox).toBe(true);
    expect(claims()).toEqual([]);
  });

  test("ids are fingerprinted in logs, never written in full", async () => {
    seedProfile();
    await post(transfer([ANON2], [USER]));
    const out = logged.join("\n");
    expect(out).not.toContain("606c62b3e26742cb8c074c6a3470bb6f");
    expect(out).toMatch(/"from":\["anon:[0-9a-f]{10}"\]/);
    expect(out).toMatch(/"to":\["uuid:11111111"\]/);
  });
});

describe("database error logging (Checker r1 LOW-3)", () => {
  const RAW = 'duplicate key value violates unique constraint "profiles_pkey"';
  const DETAILS = "Key (user_id)=(11111111-2222-4333-8444-555555555555) already exists.";

  test("a failing profile read logs and records only the step, code and a fingerprint", async () => {
    seedProfile();
    const e = ev();
    db.selectError = { table: "profiles", code: "23505", message: RAW, details: DETAILS };
    const r = await post(e);
    expect(r.status).toBe(500);
    const recorded = String(db.event(e.id)!.error);
    expect(recorded).toMatch(/^profiles_lookup failed: code=23505 fp=[0-9a-f]{10}$/);
    const out = logged.join("\n");
    expect(out).toContain('"step":"processing_failed"');
    expect(out).toContain("code=23505");
    expect(out).not.toContain("profiles_pkey");
    expect(out).not.toContain("Key (user_id)");
    expect(recorded).not.toContain("Key (user_id)");
  });

  test("a failing RPC is recorded the same way", async () => {
    seedProfile();
    const e = ev();
    db.rpcError.server_grant_subscription_credits = { code: "P0001", message: `assert_credit_caller: denied for ${USER}` };
    const r = await post(e);
    expect(r.status).toBe(500);
    expect(String(db.event(e.id)!.error)).toMatch(/^grant_subscription_credits failed: code=P0001 fp=[0-9a-f]{10}$/);
    expect(logged.join("\n")).not.toContain("assert_credit_caller");
  });
});

describe("alias claims", () => {
  test("an anonymous alias of a resolved UUID customer is claimed for that user", async () => {
    seedProfile();
    const e = ev({ type: "RENEWAL", app_user_id: USER, original_app_user_id: ANON, aliases: [ANON, USER] });
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "active" });
    expect(claims()).toEqual([`${ANON}→${USER}`]);
    expect(db.profile(USER)!.plan).toBe("professional");
  });

  test("claiming is idempotent across events", async () => {
    seedProfile();
    await post(ev({ type: "INITIAL_PURCHASE", aliases: [ANON, USER] }));
    await post(ev({ type: "RENEWAL", aliases: [ANON, USER] }));
    expect(claims()).toEqual([`${ANON}→${USER}`]);
  });

  test("an alias already claimed by another account is left alone and logged as claim_conflict", async () => {
    seedProfile();
    db.tables.subscription_claims.push({ rc_app_user_id: ANON, supabase_user_id: OTHER });
    const e = ev({ type: "RENEWAL", aliases: [ANON, USER] });
    expect((await post(e)).body.ok).toBe(true);
    expect(claims()).toEqual([`${ANON}→${OTHER}`]);
    const out = logged.join("\n");
    expect(out).toContain('"step":"claim_conflict"');
    expect(out).toContain('"path":"alias"');
    expect(out).toMatch(/"owners":\["uuid:99999999"\]/);
    expect(out).not.toContain("2a6059a728004b34ae2ff93c848137df");
    // The plan change for the resolved UUID user still applies: identity conflicts never block billing truth.
    expect(db.profile(USER)!.plan).toBe("professional");
  });

  test("a claim lookup failure surfaces as 500 so RC retries", async () => {
    seedProfile();
    const e = ev({ aliases: [ANON, USER] });
    db.selectError = { table: "subscription_claims", code: "XX000", message: "boom" };
    const r = await post(e);
    expect(r.status).toBe(500);
    expect(db.event(e.id)!.error).toContain("subscription_claims");
  });
});

describe("resolution reasons", () => {
  test("unresolved anonymous events log a fingerprint, not the id", async () => {
    const e = ev({ app_user_id: ANON, original_app_user_id: ANON, aliases: [ANON] });
    await post(e);
    const out = logged.join("\n");
    expect(out).toMatch(/"app_user":"anon:[0-9a-f]{10}"/);
    expect(out).not.toContain("2a6059a7");
  });
});

// ─── 2026-12-21 intro-credits incident: TestFlight intro purchase granted nothing ─────────────
// Live evidence: SANDBOX TRANSFER then SANDBOX RENEWAL (period_type INTRO, app_user_id = the
// Supabase uid, original_app_user_id = the device's anonymous id) were stored with user_id NULL
// and no error, because the sandbox gate returned before user resolution. Nothing showed whose
// purchase it was or why nothing was granted, and there was no way to let a tester's sandbox
// purchase grant without turning sandbox processing on for every TestFlight install.
describe("sandbox testers (intro-credits 1221)", () => {
  const INC_ANON = "$RCAnonymousID:370be5db5aa94b4c9d3b1f6f0e0a1b2c";
  /** The incident's RENEWAL, shape as stored live (ids replaced). */
  const incidentRenewal = (over: Partial<RCEvent> = {}) => ev({
    type: "RENEWAL", environment: "SANDBOX", period_type: "INTRO",
    app_user_id: USER, original_app_user_id: INC_ANON, aliases: [INC_ANON, USER],
    product_id: "professional_monthly_19", expiration_at_ms: Date.now() + DAY, purchased_at_ms: Date.now(), ...over,
  });
  const grants = () => db.rpcs.filter((r) => r.name === "server_grant_subscription_credits");

  test("not a tester: nothing mutates, but the row names the user and says why", async () => {
    seedProfile();
    const e = incidentRenewal();
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, sandbox: true });
    expect(db.profile(USER)!.plan).toBe("free");
    expect(grants()).toEqual([]);
    expect(db.tables.subscription_claims).toEqual([]);
    const row = db.event(e.id)!;
    expect(row.user_id).toBe(USER);
    expect(row.error).toBe("sandbox_not_processed");
  });

  test("tester by uuid: the incident RENEWAL (INTRO) grants the period once, key = this event", async () => {
    seedProfile();
    testers = [USER];
    const e = incidentRenewal();
    const r = await post(e);
    expect(r.body).toEqual({ ok: true, outcome: "active" });
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.profile(USER)!.subscription_product_id).toBe("professional_monthly_19");
    expect(grants()).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: e.id } }]);
    expect(db.event(e.id)!.error ?? null).toBeNull();
    // RC redelivery of the same event: duplicate, no second grant call.
    expect((await post(e)).body).toEqual({ ok: true, duplicate: true });
    expect(grants().length).toBe(1);
  });

  test("an event recorded before the tester was allowlisted is processed on redelivery, once", async () => {
    seedProfile();
    const e = incidentRenewal();
    await post(e);
    expect(grants()).toEqual([]);
    testers = [USER];
    expect((await post(e)).body).toEqual({ ok: true, outcome: "active" });
    expect((await post(e)).body).toEqual({ ok: true, duplicate: true });
    expect(grants().length).toBe(1);
  });

  test("tester by email, exact and local+* pattern; lookups only when an email entry exists", async () => {
    seedProfile();
    db.users[USER] = { email: "Tester+Paywall@Example.com" };
    testers = [OTHER];
    await post(incidentRenewal());
    expect(db.userLookups).toBe(0);
    expect(grants()).toEqual([]);
    testers = ["tester+*@example.com"];
    await post(incidentRenewal());
    expect(grants().length).toBe(1);
    testers = ["tester+paywall@example.com"];
    await post(incidentRenewal());
    expect(grants().length).toBe(2);
  });

  test("email patterns never over-match", async () => {
    seedProfile();
    for (const [email, entry] of [
      ["tester@example.com", "tester+*@example.com"],        // no +tag
      ["eviltester+x@example.com", "tester+*@example.com"], // different local part
      ["tester+x@example.com.evil.io", "tester+*@example.com"],
      ["tester+x@example.com", "*@example.com"],             // bare wildcards are not supported
      ["tester+x@example.com", ""],
    ] as const) {
      db.users[USER] = { email };
      testers = [entry];
      await post(incidentRenewal());
    }
    expect(grants()).toEqual([]);
  });

  test("tester lookup failure is fail-closed (recorded only)", async () => {
    seedProfile();
    testers = ["someone@example.com"]; // USER has no auth.users row in the fake
    const e = incidentRenewal();
    expect((await post(e)).body).toEqual({ ok: true, sandbox: true });
    expect(grants()).toEqual([]);
    expect(db.event(e.id)!.error).toBe("sandbox_not_processed");
  });

  test("the tester allowlist never touches PRODUCTION handling", async () => {
    seedProfile();
    testers = [];
    await post(incidentRenewal({ environment: "PRODUCTION" }));
    expect(grants().length).toBe(1);
  });

  test("unresolvable sandbox event still records why", async () => {
    const e = incidentRenewal({ app_user_id: INC_ANON, aliases: [INC_ANON], original_app_user_id: INC_ANON });
    expect((await post(e)).body).toEqual({ ok: true, sandbox: true });
    expect(db.event(e.id)!.error).toBe("sandbox_not_processed");
    expect(db.event(e.id)!.user_id).toBeNull();
  });

  test("sandbox TRANSFER: recorded with the destination; claims only for a tester", async () => {
    seedProfile();
    const t1 = transfer([OTHER, INC_ANON], [USER, "$RCAnonymousID:aaaabbbbccccddddeeeeffff00001111"], { environment: "SANDBOX" });
    expect((await post(t1)).body.sandbox).toBe(true);
    expect(db.event(t1.id)!.user_id).toBe(USER);
    expect(db.event(t1.id)!.error).toBe("sandbox_not_processed");
    expect(db.tables.subscription_claims).toEqual([]);
    testers = [USER];
    const t2 = transfer([INC_ANON], [USER], { environment: "SANDBOX" });
    expect((await post(t2)).body).toMatchObject({ ok: true, outcome: "transfer_linked" });
    expect(db.tables.subscription_claims).toEqual([{ rc_app_user_id: INC_ANON, supabase_user_id: USER }]);
  });
});

// ─── Audit 2026-12-22 MED-1: prevTier comes from the pinned subscription columns, never profiles.plan ───
// profiles.plan is client-writable (RLS update-own; the guard trigger pins only subscription_*), so a
// user could set it to dodge the downgrade clamp or to make a deferred downgrade look like an upgrade.
describe("MED-1: plan tampering cannot steer prevTier", () => {
  const live = () => new Date(Date.now() + 5 * DAY).toISOString();

  test("Unlimited subscriber sets plan='professional' then the downgrade RENEWAL lands: still clamps to 150", async () => {
    seedProfile({ plan: "professional", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e = ev({ type: "RENEWAL", product_id: "professional_monthly_19" });
    expect((await post(e)).body.outcome).toBe("active");
    expect(db.rpcs.map((x) => x.name)).toEqual(["server_grant_subscription_credits", "clamp_credits_to_cap"]);
    expect(db.rpcs[1]?.args).toEqual({ p_user_id: USER, p_cap: 150, p_request_id: `downgrade_clamp:${e.id}` });
  });

  test("Unlimited subscriber sets plan='free' then the downgrade RENEWAL lands: still clamps to 150", async () => {
    seedProfile({ plan: "free", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() - DAY).toISOString() });
    const e = ev({ type: "RENEWAL", product_id: "professional_monthly_19" });
    await post(e);
    expect(db.rpcs.at(-1)?.args).toEqual({ p_user_id: USER, p_cap: 150, p_request_id: `downgrade_clamp:${e.id}` });
  });

  test("plan='free' does not turn a deferred downgrade PRODUCT_CHANGE into an early upgrade + grant", async () => {
    seedProfile({ plan: "free", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: live() });
    const r = await post(ev({ type: "PRODUCT_CHANGE", product_id: "unlimited_monthly_99", new_product_id: "professional_monthly_19" }));
    expect(r.body.outcome).toBe("change_deferred");
    expect(db.profile(USER)!.subscription_product_id).toBe("unlimited_monthly_99");
    expect(db.rpcs.length).toBe(0);
  });

  test("plan='free' on a Scale subscriber: Scale→Professional PRODUCT_CHANGE stays deferred", async () => {
    seedProfile({ plan: "free", subscription_product_id: "scale_monthly_39", subscription_expires_at: live() });
    expect((await post(ev({ type: "PRODUCT_CHANGE", product_id: "scale_monthly_39", new_product_id: "professional_monthly_19" }))).body.outcome).toBe("change_deferred");
    expect(db.rpcs.length).toBe(0);
  });

  test("self-harm: a fake plan='unlimited' on a Professional subscriber neither clamps a renewal nor defers a real upgrade", async () => {
    seedProfile({ plan: "unlimited", subscription_product_id: "professional_monthly_19", subscription_expires_at: live() });
    await post(ev({ type: "RENEWAL", product_id: "professional_monthly_19", expiration_at_ms: Date.now() + 35 * DAY }));
    expect(db.rpcs.map((x) => x.name)).toEqual(["server_grant_subscription_credits"]);

    db.tables.profiles = []; db.rpcs = [];
    seedProfile({ plan: "unlimited", subscription_product_id: "professional_monthly_19", subscription_expires_at: live() });
    const up = await post(ev({ type: "PRODUCT_CHANGE", product_id: "professional_monthly_19", new_product_id: "scale_monthly_39" }));
    expect(up.body.outcome).toBe("upgraded");
    expect(db.profile(USER)!.plan).toBe("scale");
  });

  test("no recorded product (null) → prevTier free: a first purchase grants and never clamps, whatever plan says", async () => {
    seedProfile({ plan: "unlimited", subscription_product_id: null });
    expect((await post(ev({ product_id: "professional_monthly_19" }))).body.outcome).toBe("active");
    expect(db.rpcs.map((x) => x.name)).toEqual(["server_grant_subscription_credits"]);
  });

  test("a recorded product whose period ended long ago (missed EXPIRATION) counts as free", async () => {
    seedProfile({ plan: "unlimited", subscription_product_id: "unlimited_monthly_99", subscription_expires_at: new Date(Date.now() - 90 * DAY).toISOString() });
    expect((await post(ev({ product_id: "professional_monthly_19" }))).body.outcome).toBe("active");
    expect(db.rpcs.map((x) => x.name)).toEqual(["server_grant_subscription_credits"]);
  });
});

// ─── Audit 2026-12-22 MED-2: a refund must not block the user's next purchase ───
describe("MED-2: refund EXPIRATION then a new purchase", () => {
  test("annual refund mid-year, then a new monthly purchase: plan + credits apply", async () => {
    seedProfile();
    const buy = Date.now() - 20 * DAY;
    const yearEnd = buy + 365 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: yearEnd }));
    const refundAt = Date.now() - 1000;
    expect((await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: refundAt, expiration_reason: "CUSTOMER_SUPPORT" }))).body.outcome).toBe("expired");
    expect(db.profile(USER)!.subscription_expires_at).toBe(new Date(refundAt).toISOString());
    db.rpcs = [];
    const again = ev({ product_id: "professional_monthly_19", purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 30 * DAY });
    expect((await post(again)).body.outcome).toBe("active");
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.profile(USER)!.subscription_product_id).toBe("professional_monthly_19");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: again.id } }]);
  });

  test("annual refund, then a new annual purchase: applies with its own year", async () => {
    seedProfile();
    const buy = Date.now() - 100 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: Date.now() - 1000, expiration_reason: "CUSTOMER_SUPPORT" }));
    const again = ev({ product_id: "professional_annual_119", purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 365 * DAY });
    expect((await post(again)).body.outcome).toBe("active");
    expect(db.profile(USER)!.subscription_product_id).toBe("professional_annual_119");
  });

  test("monthly refund, re-subscribe inside the refunded month: applies", async () => {
    seedProfile();
    const buy = Date.now() - 3 * DAY;
    await post(ev({ product_id: "scale_monthly_39", purchased_at_ms: buy, expiration_at_ms: buy + 30 * DAY }));
    await post(ev({ type: "EXPIRATION", product_id: "scale_monthly_39", expiration_at_ms: Date.now() - 1000, expiration_reason: "CUSTOMER_SUPPORT" }));
    expect((await post(ev({ product_id: "professional_monthly_19", purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 30 * DAY }))).body.outcome).toBe("active");
    expect(db.profile(USER)!.plan).toBe("professional");
  });

  test("a late RENEWAL for the refunded annual period (purchased before the refund) stays stale", async () => {
    seedProfile();
    const buy = Date.now() - 20 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: Date.now() - 1000, expiration_reason: "CUSTOMER_SUPPORT" }));
    db.rpcs = [];
    const late = await post(ev({ type: "RENEWAL", product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    expect(late.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("free");
    expect(db.rpcs.length).toBe(0);
  });

  test("refund with no expiration_at_ms ends access now, not at the old period end", async () => {
    seedProfile();
    await post(ev({ product_id: "professional_annual_119", expiration_at_ms: Date.now() + 300 * DAY }));
    const before = Date.now();
    await post(ev({ type: "EXPIRATION", expiration_at_ms: undefined, expiration_reason: "CUSTOMER_SUPPORT" }));
    const stored = Date.parse(db.profile(USER)!.subscription_expires_at);
    expect(stored).toBeGreaterThanOrEqual(before - 1000);
    expect(stored).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

// ─── Checker r1 MED-A: a refund payload carrying the OLD period end must not leave a future expiry ───
describe("MED-A: refund EXPIRATION whose expiration_at_ms is the old period end", () => {
  test("stored expiry is clamped to now, and a new annual purchase activates + grants credits", async () => {
    seedProfile();
    const buy = Date.now() - 20 * DAY;
    const yearEnd = buy + 365 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: yearEnd }));
    const before = Date.now();
    expect((await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: yearEnd, expiration_reason: "CUSTOMER_SUPPORT" }))).body.outcome).toBe("expired");
    const stored = Date.parse(db.profile(USER)!.subscription_expires_at);
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(Date.now());
    db.rpcs = [];
    const again = ev({ product_id: "professional_annual_119", purchased_at_ms: Date.now() + 1, expiration_at_ms: Date.now() + 365 * DAY });
    expect((await post(again)).body.outcome).toBe("active");
    expect(db.profile(USER)!.plan).toBe("professional");
    expect(db.rpcs).toEqual([{ name: "server_grant_subscription_credits", args: { p_user_id: USER, p_plan: "professional", p_event_id: again.id } }]);
  });

  test("a new monthly purchase after an old-period-end refund also applies", async () => {
    seedProfile();
    const buy = Date.now() - 20 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: buy + 365 * DAY, expiration_reason: "CUSTOMER_SUPPORT" }));
    expect((await post(ev({ product_id: "scale_monthly_39", purchased_at_ms: Date.now() + 1, expiration_at_ms: Date.now() + 30 * DAY }))).body.outcome).toBe("active");
    expect(db.profile(USER)!.plan).toBe("scale");
  });

  test("a refund payload carrying the refund time is stored unchanged", async () => {
    seedProfile();
    await post(ev({ product_id: "professional_annual_119", expiration_at_ms: Date.now() + 300 * DAY }));
    const refundAt = Date.now() - 5000;
    await post(ev({ type: "EXPIRATION", expiration_at_ms: refundAt, expiration_reason: "CUSTOMER_SUPPORT" }));
    expect(db.profile(USER)!.subscription_expires_at).toBe(new Date(refundAt).toISOString());
  });

  test("a late RENEWAL for the refunded period stays stale after an old-period-end refund", async () => {
    seedProfile();
    const buy = Date.now() - 20 * DAY;
    await post(ev({ product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    await post(ev({ type: "EXPIRATION", product_id: "professional_annual_119", expiration_at_ms: buy + 365 * DAY, expiration_reason: "CUSTOMER_SUPPORT" }));
    db.rpcs = [];
    const late = await post(ev({ type: "RENEWAL", product_id: "professional_annual_119", purchased_at_ms: buy, expiration_at_ms: buy + 365 * DAY }));
    expect(late.body.outcome).toBe("stale");
    expect(db.profile(USER)!.plan).toBe("free");
    expect(db.rpcs.length).toBe(0);
  });
});
