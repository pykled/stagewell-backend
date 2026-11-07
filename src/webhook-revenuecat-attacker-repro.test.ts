/**
 * Checker r1 attacker repros for rc-claim-gap (2026-11-07), kept as permanent regression tests.
 *
 * Origin: ~/projects/stagewell/docs/logs/rc-claim-gap-repro/checker-repro.test.ts. The harness
 * is the Checker's copy, unchanged. HIGH-1 is verbatim. MED-1 is kept with its assertion
 * rewritten for Option A (TRANSFER records claims only and never moves a plan), so "no lost
 * period on retry" becomes "no partial state on retry". A third case covers claim theft.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createRevenuecatWebhookRouter, type RCEvent } from "./routes/webhook-revenuecat";

const SECRET = "test_secret_value_1234567890abc";
const USER = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
const DAY = 86_400_000;

type Row = Record<string, any>;
type Rpc = { name: string; args: Row };

/** In-memory stand-in for the slice of supabase-js the handler uses. */
class FakeDb {
  tables: { webhook_events: Row[]; profiles: Row[]; subscription_claims: Row[] } = { webhook_events: [], profiles: [], subscription_claims: [] };
  rpcs: Rpc[] = [];
  rpcError: Record<string, { code: string; message: string } | undefined> = {};
  insertError: { code: string; message: string } | null = null;
  selectError: { table: string; code: string; message: string } | null = null;

  client(): SupabaseClient {
    const db = this;
    return {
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
      const { code, message } = this.db.selectError;
      return { data: null, error: { code, message } };
    }
    return { data: this.rows(), error: null };
  }
}

let db: FakeDb;
let sandbox = false;
let secret: string | undefined = SECRET;
let production = true;
let app: Hono;
let logSpies: Array<ReturnType<typeof spyOn>> = [];
let logged: string[] = [];

beforeEach(() => {
  db = new FakeDb();
  sandbox = false;
  secret = SECRET;
  production = true;
  app = new Hono();
  app.route(
    "/api/webhooks/revenuecat",
    createRevenuecatWebhookRouter({
      getSupabase: () => db.client(),
      getSecret: () => secret,
      processSandbox: () => sandbox,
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

// ─── Checker r1 repros (rc-claim-gap) ─────────────────────────────────────────
const VICTIM = USER;       // has their OWN live Unlimited sub (own Apple ID)
const ATTACKER = OTHER;    // owns a $19 Pro receipt, knows VICTIM's UUID (public listing redirect path)
const VICTIM_ANON = "$RCAnonymousID:2a6059a728004b34ae2ff93c848137df"; // victim's signed-out device id, claimed by VICTIM
function tr(from: string[], to: string[]): RCEvent {
  return { id: `evt_${++seq}`, type: "TRANSFER", store: "APP_STORE", environment: "PRODUCTION",
    event_timestamp_ms: Date.now(), transferred_from: from as any, transferred_to: to as any };
}

describe("CHECKER HIGH-1: TRANSFER of attacker's own receipt steals the victim's profile plan", () => {
  test("logIn(victim)+restore, then logIn(attacker)+restore", async () => {
    const vExp = new Date(Date.now() + 25 * DAY).toISOString();
    db.tables.profiles.push({ user_id: VICTIM, plan: "unlimited", subscription_product_id: "unlimited_monthly_99",
      subscription_expires_at: vExp, subscription_will_renew: true });
    db.tables.profiles.push({ user_id: ATTACKER, plan: "professional", subscription_product_id: "professional_monthly_19",
      subscription_expires_at: new Date(Date.now() + 10 * DAY).toISOString(), subscription_will_renew: true });
    // 1. attacker's Pro receipt moves attacker → victim (restore while logged in as victim)
    await post(tr([ATTACKER], [VICTIM]));
    // 2. same receipt moves back victim → attacker
    const r = await post(tr([VICTIM], [ATTACKER]));
    console.info("HIGH-1 result", JSON.stringify(r.body), "victim", db.profile(VICTIM)!.plan, "attacker", db.profile(ATTACKER)!.plan);
    // Desired: victim keeps the Unlimited they still pay for; attacker never gets Unlimited.
    expect(db.profile(VICTIM)!.plan).toBe("unlimited");
    expect(db.profile(ATTACKER)!.plan).not.toBe("unlimited");
    // Option A: nothing about either profile changed at all, and no credit RPC ran.
    expect(db.profile(VICTIM)!.subscription_expires_at).toBe(vExp);
    expect(db.profile(ATTACKER)!.plan).toBe("professional");
    expect(db.rpcs).toEqual([]);
  });
});

describe("CHECKER MED-1 (adapted to Option A): a failed write leaves no partial state and the retry completes", () => {
  test("retry after a transient claim-write failure", async () => {
    db.tables.profiles.push({ user_id: OTHER, plan: "scale", subscription_product_id: "scale_monthly_39",
      subscription_expires_at: new Date(Date.now() + 20 * DAY).toISOString(), subscription_will_renew: true });
    seedProfile();
    const before = JSON.parse(JSON.stringify(db.tables.profiles));
    const ANON_SRC = "$RCAnonymousID:606c62b3e26742cb8c074c6a3470bb6f";
    const e = tr([ANON_SRC], [USER]);
    // fail the single claims upsert once
    const orig = db.client.bind(db);
    let failOnce = true;
    db.client = () => {
      const c = orig() as any;
      const from0 = c.from;
      c.from = (t: string) => {
        const q = from0(t);
        const up0 = q.upsert.bind(q);
        q.upsert = (rows: Row | Row[], opts: Row) => (failOnce && t === "subscription_claims")
          ? (failOnce = false, Promise.resolve({ error: { code: "57014", message: "timeout" } })) : up0(rows, opts);
        return q;
      };
      return c;
    };
    const r1 = await post(e);
    const r2 = await post(e); // RC retry after the 500
    console.info("MED-1", r1.status, JSON.stringify(r2.body), "dest", db.profile(USER)!.plan, "src", db.profile(OTHER)!.plan);
    expect(r1.status).toBe(500);
    expect(r2.body).toEqual({ ok: true, outcome: "transfer_linked", linked: 1 });
    expect(db.tables.subscription_claims).toEqual([{ rc_app_user_id: ANON_SRC, supabase_user_id: USER }]);
    // Plans are never moved by a TRANSFER (Option A); the next RENEWAL under the destination sets them.
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
  });
});

describe("Claim theft: an attacker cannot re-point another user's claim by knowing their UUID", () => {
  test("victim's claimed anonymous id rides along in transferred_from after logIn(victim) → logIn(attacker)", async () => {
    db.tables.profiles.push({ user_id: VICTIM, plan: "unlimited", subscription_product_id: "unlimited_monthly_99",
      subscription_expires_at: new Date(Date.now() + 25 * DAY).toISOString(), subscription_will_renew: true });
    db.tables.profiles.push({ user_id: ATTACKER, plan: "free", subscription_expires_at: null });
    db.tables.subscription_claims.push({ rc_app_user_id: VICTIM_ANON, supabase_user_id: VICTIM });
    const before = JSON.parse(JSON.stringify(db.tables.profiles));
    const ATTACKER_ANON = "$RCAnonymousID:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    // 1. attacker restores while logged in as the victim: attacker's ids become the victim's.
    await post(tr([ATTACKER, ATTACKER_ANON], [VICTIM]));
    // 2. attacker logs back in as themself and restores: RC lists the victim's customer as the source.
    const r = await post(tr([VICTIM, VICTIM_ANON, ATTACKER_ANON], [ATTACKER]));
    expect(r.body).toEqual({ ok: false, reason: "claim_conflict" });
    expect(db.tables.subscription_claims.find((c) => c.rc_app_user_id === VICTIM_ANON)!.supabase_user_id).toBe(VICTIM);
    expect(db.tables.subscription_claims.some((c) => c.supabase_user_id === ATTACKER)).toBe(false);
    expect(db.tables.profiles).toEqual(before);
    expect(db.rpcs).toEqual([]);
    const out = logged.join("\n");
    expect(out).toContain('"step":"claim_conflict"');
    expect(out).not.toContain("2a6059a728004b34ae2ff93c848137df");
    expect(out).not.toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });
});
