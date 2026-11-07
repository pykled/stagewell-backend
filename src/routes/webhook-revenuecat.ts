/**
 * RevenueCat Webhook Handler
 *
 * Endpoint: POST /api/webhooks/revenuecat
 *
 * Receives server-side subscription lifecycle events from RevenueCat and keeps
 * the Supabase database in sync — independent of client-side RC SDK calls.
 * The webhook is the source of truth for subscription_* columns; the app's own
 * plan writes never carry an expiry, so a webhook event always wins over them.
 *
 * Events handled:
 *   INITIAL_PURCHASE / RENEWAL   → set paid tier + expiry, grant credits for the period (idempotent)
 *   PRODUCT_CHANGE               → applied only when new_product_id is an upgrade (Apple upgrades are
 *                                  immediate); downgrades take effect on the RENEWAL that carries them
 *   CANCELLATION / BILLING_ISSUE → will_renew=false; access preserved until expiration
 *   UNCANCELLATION               → will_renew=true
 *   EXPIRATION                   → downgrade to free + clamp credits, unless a later period is recorded;
 *                                  subscription_expires_at keeps the ended period for ordering checks
 *   NON_RENEWING_PURCHASE        → credit pack via grant_credit_pack (amount from PACK_CREDITS)
 *   TRANSFER                     → the store receipt moved from transferred_from to transferred_to:
 *                                  anonymous ids in transferred_from are claimed for the destination
 *                                  user (existing claims are re-pointed), a live paid period on a
 *                                  source profile is copied to the destination (never lowering it),
 *                                  and the source profile is downgraded to free + clamped. No credits
 *                                  are granted here; the next RENEWAL for the destination does that.
 * Everything else (TEST, SUBSCRIPTION_EXTENDED, …) is acknowledged with 200 and ignored.
 *
 * Idempotency:
 *   The event.id from RC is written to webhook_events BEFORE any state mutation.
 *   A UNIQUE constraint on event_id means duplicate deliveries hit a conflict and
 *   are rejected before touching profiles or credit_ledger. Every RPC below is
 *   itself idempotent, so re-processing a previously failed event is safe.
 *
 * Environment:
 *   SANDBOX events are recorded in webhook_events but do not touch profiles or
 *   credits unless REVENUECAT_PROCESS_SANDBOX=true (TestFlight purchases are free).
 *
 * User resolution:
 *   app_user_id, original_app_user_id and aliases are searched for a Supabase
 *   user UUID that has a profiles row; failing that, subscription_claims maps an
 *   $RCAnonymousID to a user. Unresolvable events are recorded with 200 and an
 *   error of the form unresolved_user:<reason> (see ResolveReason).
 *   When a customer resolves through a UUID and the payload also carries
 *   anonymous ids, those ids are claimed for the user (first claim wins), so a
 *   later event that names only the anonymous id still resolves.
 *
 * Logging:
 *   Ids never appear in full. UUIDs log as uuid:<first 8>, every other RC id as
 *   anon:<10 hex of sha256> (see fp()).
 *
 * Authorization:
 *   RC sends the configured value in the Authorization header. Both the raw
 *   secret and "Bearer <secret>" are accepted; comparison is constant-time.
 */

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../env";
import { getSupabaseAdmin } from "../lib/supabase-admin";

// ─── Types ────────────────────────────────────────────────────────────────────

/** RC event types we act on. All others are acknowledged and ignored. */
const ACTIVE_EVENTS    = new Set(["INITIAL_PURCHASE", "RENEWAL"]);
const CHANGE_EVENTS    = new Set(["PRODUCT_CHANGE"]);
const INACTIVE_EVENTS  = new Set(["EXPIRATION"]);
const RENEW_OFF_EVENTS = new Set(["CANCELLATION", "BILLING_ISSUE"]);
const RENEW_ON_EVENTS  = new Set(["UNCANCELLATION"]);
const PACK_EVENTS      = new Set(["NON_RENEWING_PURCHASE"]);
const TRANSFER_EVENTS  = new Set(["TRANSFER"]);
const ALL_HANDLED = new Set([
  ...ACTIVE_EVENTS, ...CHANGE_EVENTS, ...INACTIVE_EVENTS, ...RENEW_OFF_EVENTS, ...RENEW_ON_EVENTS, ...PACK_EVENTS,
  ...TRANSFER_EVENTS,
]);

type Tier = "professional" | "scale" | "unlimited";

/**
 * Tier rank used to detect effective downgrades.
 * Higher number = more premium. A RENEWAL is a downgrade when the new tier
 * rank is strictly less than the previously active tier rank.
 */
const TIER_RANK: Record<string, number> = {
  free:         0,
  professional: 1,
  scale:        2,
  unlimited:    3,
};

/**
 * Monthly credit cap per tier.
 * null = unlimited tier (daily-reset model — no static monthly cap to clamp to).
 * These must mirror the TIER_CREDITS constants in the mobile subscription store.
 */
const TIER_CAP: Record<string, number | null> = {
  free:         3,
  professional: 20,
  scale:        50,
  unlimited:    null,
};

/** Subscription product ids (App Store Connect / RC offering stagewell_v2). */
const PRODUCT_TIER: Record<string, Tier> = {
  professional_monthly_19: "professional",
  scale_monthly_39:        "scale",
  unlimited_monthly_99:    "unlimited",
};

/**
 * Consumable credit packs (ASC: credits_10 $15, credits_25 $30, credits_50 $50;
 * credits_pack_20 is the id named in 20260915_pricing_v2_grants.sql).
 * Amounts are the product definitions — do not change them here.
 */
const PACK_CREDITS: Record<string, number> = {
  credits_10:      10,
  credits_25:      25,
  credits_50:      50,
  credits_pack_20: 20,
};

/** A minimal typed view of the RevenueCat event object. */
export interface RCEvent {
  id: string;
  type: string;
  app_user_id?: string | null;
  original_app_user_id?: string | null;
  aliases?: string[] | null;
  product_id?: string | null;
  new_product_id?: string | null;
  entitlement_ids?: string[] | null;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  event_timestamp_ms?: number | null;
  expiration_reason?: string | null;
  environment?: "PRODUCTION" | "SANDBOX";
  store?: string;
  period_type?: string;
  purchased_at_ms?: number;
  /** TRANSFER only: app user ids the receipt moved from / to. Typed unknown: RC's shape is validated at runtime. */
  transferred_from?: unknown;
  transferred_to?: unknown;
}

/**
 * Why an event could not be tied to a Supabase user. Recorded on the
 * webhook_events row as `unresolved_user:<reason>` (or
 * `transfer_destination_unresolved:<reason>` for TRANSFER).
 *   no_user_id          – payload carried no usable id at all
 *   no_profile          – only UUIDs were given and none has a profiles row (deleted account)
 *   ambiguous_alias     – two or more UUIDs with profiles and no app_user_id among them
 *   anonymous_unclaimed – only anonymous ids, none present in subscription_claims
 *   ambiguous_claim     – anonymous ids claimed by two or more different users
 */
export type ResolveReason = "no_user_id" | "no_profile" | "ambiguous_alias" | "anonymous_unclaimed" | "ambiguous_claim";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Derive a subscription tier from a RevenueCat product identifier.
 * Explicit table first; substring match kept for renamed SKUs of the same tier.
 * Returns null for an unknown product so it can never silently become professional.
 */
export function tierFromProductId(productId: unknown): Tier | null {
  if (typeof productId !== "string" || !productId) return null;
  const lower = productId.toLowerCase();
  if (PRODUCT_TIER[lower]) return PRODUCT_TIER[lower];
  if (lower.includes("unlimited"))    return "unlimited";
  if (lower.includes("scale"))        return "scale";
  if (lower.includes("professional")) return "professional";
  return null;
}

export function packCreditsFromProductId(productId: unknown): number | null {
  if (typeof productId !== "string" || !productId) return null;
  return PACK_CREDITS[productId.toLowerCase()] ?? null;
}

/** Constant-time compare of the Authorization header against the secret (raw or Bearer form). */
export function authorized(header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const want = digest(secret);
  const raw = header.trim();
  const bearer = raw.replace(/^Bearer\s+/i, "");
  // Evaluate both so timing does not reveal which form matched.
  const a = timingSafeEqual(digest(raw), want);
  const b = timingSafeEqual(digest(bearer), want);
  return a || b;
}

/** One JSON line per step. User ids are truncated; no emails or payloads are logged. */
function log(level: "info" | "warn" | "error", step: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ evt: "rc_webhook", step, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/**
 * Log-safe fingerprint of an RC app user id. UUIDs keep their first 8 chars
 * (they are our own opaque user ids); anything else is hashed so an anonymous
 * id can be correlated across log lines without ever being written out.
 */
export const fp = (id: string | null | undefined): string | null =>
  !id ? null
    : UUID_RE.test(id) ? `uuid:${id.slice(0, 8).toLowerCase()}`
    : `anon:${createHash("sha256").update(id).digest("hex").slice(0, 10)}`;

const fps = (ids: readonly string[]) => ids.slice(0, 10).map(fp);

const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 200;
const isUuid = (x: string) => UUID_RE.test(x);
/** De-duplicated, bounded list of usable ids out of whatever RC sent. */
const idList = (...sources: unknown[]): string[] => {
  const out: string[] = [];
  for (const s of sources) {
    if (Array.isArray(s)) out.push(...s.filter(isStr));
    else if (isStr(s)) out.push(s);
  }
  return [...new Set(out)].slice(0, 50);
};

type Resolved = { userId: string; via: "app_user_id" | "alias" | "claim" } | { userId: null; reason: ResolveReason };

/** Profiles rows that exist for the given UUIDs (lower-cased). */
async function existingProfiles(supabase: SupabaseClient, uuids: string[]): Promise<Set<string>> {
  if (uuids.length === 0) return new Set();
  const { data, error } = await supabase.from("profiles").select("user_id").in("user_id", uuids);
  if (error) throw new Error(`profiles lookup failed: code=${error.code} msg=${error.message}`);
  return new Set((data ?? []).map((r: { user_id: string }) => String(r.user_id).toLowerCase()));
}

/** subscription_claims rows for the given RC ids → map rc id → owner (lower-cased). */
async function claimsFor(supabase: SupabaseClient, rcIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rcIds.length === 0) return out;
  const { data, error } = await supabase
    .from("subscription_claims")
    .select("rc_app_user_id, supabase_user_id")
    .in("rc_app_user_id", rcIds);
  if (error) throw new Error(`subscription_claims lookup failed: code=${error.code} msg=${error.message}`);
  for (const r of (data ?? []) as Array<{ rc_app_user_id: string; supabase_user_id: string }>) {
    out.set(String(r.rc_app_user_id), String(r.supabase_user_id).toLowerCase());
  }
  return out;
}

/**
 * Find the Supabase user behind a set of RC ids. Only ids with a profiles row
 * count, so a deleted account can never reach a uuid FK or an RPC.
 *   1. `primary` (RC's app_user_id) wins when it is a UUID with a profile.
 *   2. Otherwise exactly one UUID among the candidates with a profile.
 *   3. Otherwise subscription_claims maps an RC id (e.g. $RCAnonymousID:…) to exactly one user.
 */
async function resolveIds(supabase: SupabaseClient, primary: string | null, candidates: string[]): Promise<Resolved> {
  const uuids = [...new Set(candidates.filter(isUuid).map((x) => x.toLowerCase()))];

  if (uuids.length > 0) {
    const have = await existingProfiles(supabase, uuids);
    const p = primary && isUuid(primary) ? primary.toLowerCase() : null;
    if (p && have.has(p)) return { userId: p, via: "app_user_id" };
    const hits = uuids.filter((u) => have.has(u));
    const only = hits[0];
    if (hits.length === 1 && only !== undefined) return { userId: only, via: "alias" };
    if (hits.length > 1) return { userId: null, reason: "ambiguous_alias" };
  }

  const others = candidates.filter((x) => !isUuid(x));
  if (others.length > 0) {
    const owners = [...new Set((await claimsFor(supabase, others)).values())];
    const owner = owners[0];
    if (owners.length === 1 && owner !== undefined && isUuid(owner)) {
      const have = await existingProfiles(supabase, [owner]);
      if (have.has(owner)) return { userId: owner, via: "claim" };
      return { userId: null, reason: "no_profile" };
    }
    if (owners.length > 1) return { userId: null, reason: "ambiguous_claim" };
    if (uuids.length === 0) return { userId: null, reason: "anonymous_unclaimed" };
  }
  return { userId: null, reason: uuids.length > 0 ? "no_profile" : "no_user_id" };
}

function resolveUser(supabase: SupabaseClient, event: RCEvent): Promise<Resolved> {
  const primary = isStr(event.app_user_id) ? event.app_user_id : null;
  return resolveIds(supabase, primary, idList(event.app_user_id, event.original_app_user_id, event.aliases));
}

/**
 * The customer resolved through one of its UUIDs; claim every anonymous id RC
 * lists for the same customer so an event that later names only that id (or
 * a sign-in on another device) still finds the user. First claim wins: an id
 * already owned by a different account is left alone and logged.
 */
async function claimAliases(supabase: SupabaseClient, event: RCEvent, userId: string, ctx: Record<string, unknown>) {
  const anon = idList(event.app_user_id, event.original_app_user_id, event.aliases).filter((x) => !isUuid(x));
  if (anon.length === 0) return;
  const owned = await claimsFor(supabase, anon);
  const rows: Array<{ rc_app_user_id: string; supabase_user_id: string }> = [];
  for (const id of anon) {
    const owner = owned.get(id);
    if (owner === undefined) rows.push({ rc_app_user_id: id, supabase_user_id: userId });
    else if (owner !== userId) log("warn", "alias_claimed_by_other", { ...ctx, alias: fp(id), owner: fp(owner) });
  }
  if (rows.length === 0) return;
  // ignoreDuplicates = ON CONFLICT DO NOTHING: a concurrent claim by another account is never overwritten.
  const { error } = await supabase.from("subscription_claims").upsert(rows, { onConflict: "rc_app_user_id", ignoreDuplicates: true });
  if (error) throw fail("claim_aliases", error);
  log("info", "aliases_claimed", { ...ctx, claimed: rows.length });
}

const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const msOrNull = (iso: string | null | undefined) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};
/** Epoch ms within Date's range (RC always sends numbers; anything else is treated as absent). */
const finiteMs = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? ms : null);

function fail(step: string, err: { code?: string; message?: string; details?: string | null }) {
  if (err.code === "42P10") {
    log("error", step, { hint: "missing unique index idx_credit_ledger_meta_request_id — run migration 20260321_credit_consume_idempotency.sql" });
  }
  return new Error(`${step} failed: code=${err.code} msg=${err.message} details=${err.details ?? ""}`);
}

// ─── Router ───────────────────────────────────────────────────────────────────

export interface RevenuecatWebhookDeps {
  getSupabase: () => SupabaseClient | null;
  getSecret: () => string | undefined;
  processSandbox: () => boolean;
  isProduction: () => boolean;
}

const defaultDeps: RevenuecatWebhookDeps = {
  getSupabase: getSupabaseAdmin,
  getSecret: () => env.REVENUECAT_WEBHOOK_SECRET,
  processSandbox: () => /^(1|true|yes)$/i.test(process.env.REVENUECAT_PROCESS_SANDBOX ?? ""),
  isProduction: () => env.NODE_ENV === "production",
};

export function createRevenuecatWebhookRouter(deps: RevenuecatWebhookDeps = defaultDeps) {
  const router = new Hono();

  // GET kept for deployment verification
  router.get("/", (c) => c.text("RevenueCat webhook route is live"));

  // RC payloads are a few KB; anything far larger is not RevenueCat.
  router.post("/", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "Payload too large" }, 413) }), async (c) => {
    // ── 1. Verify webhook secret ────────────────────────────────────────────
    const expectedSecret = deps.getSecret();
    if (expectedSecret) {
      if (!authorized(c.req.header("Authorization"), expectedSecret)) {
        log("warn", "auth_rejected", { has_header: Boolean(c.req.header("Authorization")) });
        return c.json({ error: "Unauthorized" }, 401);
      }
    } else if (deps.isProduction()) {
      log("error", "auth_unconfigured");
      return c.json({ error: "Webhook secret not configured" }, 503);
    } else {
      log("warn", "auth_skipped_dev");
    }

    // ── 2. Parse and validate payload ───────────────────────────────────────
    let body: { event?: RCEvent; api_version?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }

    const event = body?.event;
    if (!event || typeof event !== "object" || typeof event.id !== "string" || !event.id
        || event.id.length > 200 || typeof event.type !== "string" || !event.type) {
      return c.json({ error: "Missing required event fields (id, type)" }, 400);
    }

    const { id: eventId, type: eventType } = event;
    // Only an explicit PRODUCTION event may change state by default.
    const rcEnv = event.environment === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
    const base = { event_id: eventId, type: eventType.slice(0, 40), env: rcEnv };

    // Acknowledge but ignore event types we don't handle (TEST, SUBSCRIPTION_EXTENDED, …)
    if (!ALL_HANDLED.has(eventType)) {
      log("info", "skipped_unhandled", base);
      return c.json({ ok: true, skipped: true });
    }

    // ── 3. Build DB client ──────────────────────────────────────────────────
    const supabase = deps.getSupabase();
    if (!supabase) {
      log("error", "supabase_unconfigured", base);
      return c.json({ error: "Supabase not configured" }, 503);
    }

    // ── 4. Idempotency — insert event_id before mutating any state ──────────
    //    user_id is filled in only after resolution confirms a profile row, so an
    //    $RCAnonymousID (22P02) or a deleted account (FK) can never fail this insert.
    const appUser = typeof event.app_user_id === "string" ? event.app_user_id : null;
    const { error: insertErr } = await supabase.from("webhook_events").insert({
      event_id:    eventId,
      event_type:  eventType,
      user_id:     null,
      product_id:  [event.new_product_id, event.product_id].find((x) => typeof x === "string")?.slice(0, 200) ?? null,
      environment: rcEnv,
      payload:     event as unknown as Record<string, unknown>,
    });

    if (insertErr) {
      if (insertErr.code === "23505") {
        // Already seen. Re-process only if the prior attempt recorded an error.
        const { data: prior, error: priorErr } = await supabase
          .from("webhook_events")
          .select("error")
          .eq("event_id", eventId)
          .maybeSingle();
        if (priorErr) {
          log("error", "dedupe_read_failed", { ...base, code: priorErr.code });
          return c.json({ error: "Database error" }, 500);
        }
        if (!prior?.error) {
          log("info", "duplicate", base);
          return c.json({ ok: true, duplicate: true });
        }
        log("info", "reprocess_failed_event", base);
        await supabase
          .from("webhook_events")
          .update({ error: null, processed_at: new Date().toISOString() })
          .eq("event_id", eventId);
      } else {
        // Unexpected DB error — surface it so RC retries
        log("error", "insert_failed", { ...base, code: insertErr.code });
        return c.json({ error: "Database error" }, 500);
      }
    }

    const recordError = async (message: string) => {
      await supabase.from("webhook_events").update({ error: message }).eq("event_id", eventId);
    };

    // ── 5. Sandbox gate ─────────────────────────────────────────────────────
    if (rcEnv === "SANDBOX" && !deps.processSandbox()) {
      log("info", "sandbox_recorded_only", base);
      return c.json({ ok: true, sandbox: true });
    }

    // ── 6. Resolve user + process ───────────────────────────────────────────
    let userId: string | null = null;
    try {
      // TRANSFER has no app_user_id of its own; it names source and destination ids.
      if (TRANSFER_EVENTS.has(eventType)) {
        const t = await processTransfer(supabase, event, base);
        if (t.userId) {
          userId = t.userId;
          await supabase.from("webhook_events").update({ user_id: t.userId }).eq("event_id", eventId);
        }
        if (t.error) {
          await recordError(t.error);
          return c.json({ ok: false, reason: t.error.split(":")[0] });
        }
        return c.json({ ok: true, outcome: t.outcome, linked: t.linked });
      }

      const resolved = await resolveUser(supabase, event);
      if (resolved.userId === null) {
        // Not retryable: RC would deliver the same ids again. Recorded for backfill.
        log("warn", "user_unresolved", { ...base, reason: resolved.reason, app_user: fp(appUser) });
        await recordError(`unresolved_user:${resolved.reason}`);
        return c.json({ ok: false, reason: "unresolved_user" });
      }
      userId = resolved.userId;
      const ctx = { ...base, user: fp(userId), via: resolved.via };
      await supabase.from("webhook_events").update({ user_id: userId }).eq("event_id", eventId);

      // Identity is independent of the product/period, so record it before processing.
      if (resolved.via !== "claim") await claimAliases(supabase, event, userId, ctx);

      const result = await processEvent(supabase, event, userId, ctx);
      if (result.error) {
        await recordError(result.error);
        log("warn", "not_applied", { ...ctx, reason: result.error });
        return c.json({ ok: false, reason: result.error });
      }
      log("info", "done", { ...ctx, outcome: result.outcome });
      return c.json({ ok: true, outcome: result.outcome });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", "processing_failed", { ...base, user: fp(userId), error: message });
      await recordError(message);
      // Return 500 so RevenueCat retries the delivery
      return c.json({ error: "Processing failed" }, 500);
    }
  });

  return router;
}

type Outcome = { outcome?: string; error?: string };

async function processEvent(
  supabase: SupabaseClient,
  event: RCEvent,
  userId: string,
  ctx: Record<string, unknown>,
): Promise<Outcome> {
  const eventId = event.id;
  const type = event.type;
  const now = new Date().toISOString();

  // ── Credit packs ──────────────────────────────────────────────────────────
  if (PACK_EVENTS.has(type)) {
    const credits = packCreditsFromProductId(event.product_id);
    if (!credits) return { error: `unknown_pack_product:${String(event.product_id ?? "").slice(0, 60)}` };
    const { data, error } = await supabase.rpc("grant_credit_pack", {
      p_user_id: userId, p_credits: credits, p_event_id: eventId, p_product_id: String(event.product_id),
    });
    if (error) throw fail("grant_credit_pack", error);
    log("info", "pack_granted", { ...ctx, credits, granted: (data as { granted?: boolean } | null)?.granted ?? null });
    return { outcome: "pack" };
  }

  // Current profile state, needed by every subscription branch.
  const { data: profile, error: readErr } = await supabase
    .from("profiles")
    .select("plan, subscription_expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (readErr) throw fail("read_profile", readErr);
  const prevTier = String(profile?.plan ?? "free");
  const currentExpiryMs = msOrNull(profile?.subscription_expires_at as string | null | undefined);
  const eventExpiryMs = finiteMs(event.expiration_at_ms);

  // ── INITIAL_PURCHASE / RENEWAL / upgrade PRODUCT_CHANGE ───────────────────
  if (ACTIVE_EVENTS.has(type) || CHANGE_EVENTS.has(type)) {
    let productId = typeof event.product_id === "string" ? event.product_id : null;
    if (CHANGE_EVENTS.has(type)) {
      // product_id is the OLD product; new_product_id is where the user is going.
      const next = tierFromProductId(event.new_product_id);
      if (!next) return { error: `unknown_product:${String(event.new_product_id ?? "").slice(0, 60)}` };
      if ((TIER_RANK[next] ?? 0) <= (TIER_RANK[prevTier] ?? 0)) return { outcome: "change_deferred" };
      productId = typeof event.new_product_id === "string" ? event.new_product_id : null;
    }

    const tier = tierFromProductId(productId);
    if (!tier) return { error: `unknown_product:${String(productId ?? "").slice(0, 60)}` };

    // Out-of-order guard: an older period must not overwrite a newer one.
    // EXPIRATION keeps the ended period's expiry, so a late RENEWAL for that same
    // period cannot resurrect it either.
    if (eventExpiryMs !== null && currentExpiryMs !== null
        && (eventExpiryMs < currentExpiryMs || (eventExpiryMs === currentExpiryMs && prevTier === "free"))) {
      return { outcome: "stale" };
    }

    const { error: profileErr } = await supabase
      .from("profiles")
      .update({
        plan:                    tier,
        subscription_product_id: productId,
        // A malformed expiry keeps the stored one so the ordering guard stays armed.
        subscription_expires_at: eventExpiryMs !== null ? isoOrNull(eventExpiryMs) : (profile?.subscription_expires_at ?? null),
        subscription_will_renew: true,
        subscription_updated_at: now,
      })
      .eq("user_id", userId);
    if (profileErr) throw fail("update_profile", profileErr);

    // Grant credits for this period (idempotent via server_grant_subscription_credits).
    // Uses the same request_id keys as the client so whichever side runs first wins.
    const { data: grantData, error: grantErr } = await supabase.rpc("server_grant_subscription_credits", {
      p_user_id: userId, p_plan: tier, p_event_id: eventId,
    });
    if (grantErr) throw fail("grant_subscription_credits", grantErr);
    log("info", "credits", { ...ctx, tier, prev: prevTier, granted: (grantData as { granted?: boolean } | null)?.granted ?? null });

    // Effective downgrade clamp (e.g. Scale→Professional on RENEWAL). CANCELLATION
    // only marks will_renew=false, so the clamp happens when the lower tier is live.
    if ((TIER_RANK[tier] ?? 0) < (TIER_RANK[prevTier] ?? 0)) {
      const cap = TIER_CAP[tier];
      if (cap !== null && cap !== undefined) {
        const { error: clampErr } = await supabase.rpc("clamp_credits_to_cap", {
          p_user_id: userId, p_cap: cap, p_request_id: `downgrade_clamp:${eventId}`,
        });
        if (clampErr) throw fail("clamp_credits_to_cap", clampErr);
        log("info", "downgrade_clamp", { ...ctx, prev: prevTier, tier, cap });
      }
    }
    return { outcome: CHANGE_EVENTS.has(type) ? "upgraded" : "active" };
  }

  // ── CANCELLATION / BILLING_ISSUE / UNCANCELLATION — renewal flag only ─────
  if (RENEW_OFF_EVENTS.has(type) || RENEW_ON_EVENTS.has(type)) {
    // No ordering guard: subscription_updated_at is our processing clock, not RC's
    // event clock, so comparing them drops real cancellations. will_renew is
    // informational (nothing reads it); the next RENEWAL/EXPIRATION corrects it.
    const willRenew = RENEW_ON_EVENTS.has(type);
    const { error } = await supabase
      .from("profiles")
      .update({ subscription_will_renew: willRenew, subscription_updated_at: now })
      .eq("user_id", userId);
    if (error) throw fail("update_will_renew", error);
    return { outcome: willRenew ? "renew_on" : "renew_off" };
  }

  // ── EXPIRATION — subscription ended, downgrade to free ───────────────────
  if (INACTIVE_EVENTS.has(type)) {
    // A later period (renewal or re-purchase delivered first) wins — except a
    // refund/revocation (expiration_reason CUSTOMER_SUPPORT), which ends access now.
    const refund = event.expiration_reason === "CUSTOMER_SUPPORT";
    if (!refund && eventExpiryMs !== null && currentExpiryMs !== null && currentExpiryMs > eventExpiryMs) {
      return { outcome: "stale" };
    }
    const { error: profileErr } = await supabase
      .from("profiles")
      .update({
        plan:                    "free",
        subscription_product_id: null,
        // Keep the later of the two so a retried RENEWAL for a refunded period stays stale.
        subscription_expires_at: isoOrNull(
          eventExpiryMs !== null && currentExpiryMs !== null ? Math.max(eventExpiryMs, currentExpiryMs) : (eventExpiryMs ?? currentExpiryMs),
        ),
        subscription_will_renew: false,
        subscription_updated_at: now,
      })
      .eq("user_id", userId);
    if (profileErr) throw fail("expire_profile", profileErr);

    // Clamp credits to the free-tier cap; event id keeps retries from applying it twice.
    const { error: clampErr } = await supabase.rpc("clamp_credits_to_free_tier", {
      p_user_id: userId, p_request_id: `downgrade_clamp:${eventId}`,
    });
    if (clampErr) throw fail("clamp_credits_to_free_tier", clampErr);
    return { outcome: "expired" };
  }

  return { outcome: "ignored" };
}

// ─── TRANSFER ─────────────────────────────────────────────────────────────────

type TransferOutcome = "transfer_linked" | "transfer_moved" | "transfer_noop";
type TransferResult = { userId: string | null; linked: number; outcome?: TransferOutcome; error?: string };

/**
 * RC moved a store receipt from the `transferred_from` customer to the
 * `transferred_to` customer (Restore Purchases on a device signed into another
 * account, or a dashboard transfer). Three idempotent steps:
 *   1. Every anonymous source id is claimed for the destination user; a claim
 *      another account held is re-pointed, because RC is authoritative about
 *      who owns the receipt now.
 *   2. Each source profile (UUID in transferred_from, or owner of a claim on a
 *      source id) that still shows a paid plan is downgraded to free and its
 *      credits clamped. subscription_expires_at is kept so a late RENEWAL for
 *      the moved period stays stale on the old account.
 *   3. The best *live* paid period found on a source (expiry in the future) is
 *      copied to the destination, but only if it is higher than, or the same
 *      tier with a later expiry than, what the destination already has. An
 *      expired or refunded period is never copied, and no credits are granted:
 *      the moved period's credits were already granted once, to the source.
 * The destination must resolve to exactly one profile; two different accounts
 * among the destination ids, a deleted account, or an unclaimed anonymous
 * destination are recorded as transfer_destination_unresolved:<reason>.
 */
async function processTransfer(supabase: SupabaseClient, event: RCEvent, base: Record<string, unknown>): Promise<TransferResult> {
  const eventId = event.id;
  const from = Array.isArray(event.transferred_from) ? idList(event.transferred_from) : null;
  const to = Array.isArray(event.transferred_to) ? idList(event.transferred_to) : null;
  if (!from || !to || from.length === 0 || to.length === 0) {
    log("warn", "transfer_malformed", { ...base, has_from: Array.isArray(event.transferred_from), has_to: Array.isArray(event.transferred_to) });
    return { userId: null, linked: 0, error: "transfer_malformed" };
  }
  const ctx = { ...base, from: fps(from), to: fps(to) };

  // Destination: no primary id — two different accounts among the destination ids is ambiguous.
  const dest = await resolveIds(supabase, null, to);
  if (dest.userId === null) {
    log("warn", "transfer_destination_unresolved", { ...ctx, reason: dest.reason });
    return { userId: null, linked: 0, error: `transfer_destination_unresolved:${dest.reason}` };
  }
  const destId = dest.userId;

  // Sources: UUIDs with a profile, plus owners (with a profile) of claims on anonymous source ids.
  const fromUuids = [...new Set(from.filter(isUuid).map((x) => x.toLowerCase()))];
  const fromAnon = from.filter((x) => !isUuid(x));
  const owned = await claimsFor(supabase, fromAnon);
  const have = await existingProfiles(supabase, [...new Set([...fromUuids, ...owned.values()])]);
  const sources = new Set<string>([...fromUuids, ...owned.values()].filter((u) => have.has(u) && u !== destId));

  // 1. Claims: every anonymous source id now belongs to the destination (insert or re-point).
  const rows = fromAnon
    .filter((id) => owned.get(id) !== destId)
    .map((rc_app_user_id) => ({ rc_app_user_id, supabase_user_id: destId }));
  if (rows.length > 0) {
    const { error } = await supabase.from("subscription_claims").upsert(rows, { onConflict: "rc_app_user_id" });
    if (error) throw fail("transfer_claims", error);
    log("info", "transfer_claims_written", { ...ctx, dest: fp(destId), linked: rows.length, repointed: rows.filter((r) => owned.has(r.rc_app_user_id)).length });
  }

  // 2. Sources: remember the best live period, then downgrade.
  const now = new Date().toISOString();
  let best: { plan: string; product: string | null; expiryMs: number; willRenew: boolean } | null = null;
  let moved = false;
  for (const src of sources) {
    const { data: p, error } = await supabase
      .from("profiles")
      .select("plan, subscription_product_id, subscription_expires_at, subscription_will_renew")
      .eq("user_id", src)
      .maybeSingle();
    if (error) throw fail("read_source_profile", error);
    const plan = String(p?.plan ?? "free");
    if (!p || plan === "free") continue;

    const expiryMs = msOrNull(p.subscription_expires_at as string | null | undefined);
    if (expiryMs !== null && expiryMs > Date.now()) {
      const rank = TIER_RANK[plan] ?? 0;
      const bestRank = best ? (TIER_RANK[best.plan] ?? 0) : -1;
      if (!best || rank > bestRank || (rank === bestRank && expiryMs > best.expiryMs)) {
        best = {
          plan,
          product: typeof p.subscription_product_id === "string" ? p.subscription_product_id : null,
          expiryMs,
          willRenew: p.subscription_will_renew !== false,
        };
      }
    }

    // The receipt left this account. Keep subscription_expires_at so the ordering guard stays armed.
    const { error: downErr } = await supabase
      .from("profiles")
      .update({ plan: "free", subscription_product_id: null, subscription_will_renew: false, subscription_updated_at: now })
      .eq("user_id", src);
    if (downErr) throw fail("transfer_downgrade_source", downErr);
    const { error: clampErr } = await supabase.rpc("clamp_credits_to_free_tier", {
      p_user_id: src, p_request_id: `transfer_clamp:${eventId}`,
    });
    if (clampErr) throw fail("clamp_credits_to_free_tier", clampErr);
    log("info", "transfer_source_downgraded", { ...ctx, source: fp(src), prev: plan, live: expiryMs !== null && expiryMs > Date.now() });
    moved = true;
  }

  // 3. Destination: apply the best live period, never lowering what it already has.
  if (best) {
    const { data: d, error } = await supabase
      .from("profiles")
      .select("plan, subscription_expires_at")
      .eq("user_id", destId)
      .maybeSingle();
    if (error) throw fail("read_destination_profile", error);
    const destRank = TIER_RANK[String(d?.plan ?? "free")] ?? 0;
    const destExpiry = msOrNull(d?.subscription_expires_at as string | null | undefined);
    const bestRank = TIER_RANK[best.plan] ?? 0;
    const higher = bestRank > destRank || (bestRank === destRank && (destExpiry === null || best.expiryMs > destExpiry));
    if (higher) {
      const { error: upErr } = await supabase
        .from("profiles")
        .update({
          plan:                    best.plan,
          subscription_product_id: best.product,
          subscription_expires_at: isoOrNull(best.expiryMs),
          subscription_will_renew: best.willRenew,
          subscription_updated_at: now,
        })
        .eq("user_id", destId);
      if (upErr) throw fail("transfer_update_destination", upErr);
      log("info", "transfer_destination_updated", { ...ctx, dest: fp(destId), tier: best.plan });
      moved = true;
    } else {
      log("info", "transfer_destination_kept", { ...ctx, dest: fp(destId), tier: String(d?.plan ?? "free"), offered: best.plan });
    }
  }

  const outcome: TransferOutcome = moved ? "transfer_moved" : rows.length > 0 ? "transfer_linked" : "transfer_noop";
  log("info", "transfer_done", { ...ctx, dest: fp(destId), sources: sources.size, linked: rows.length, outcome });
  return { userId: destId, linked: rows.length, outcome };
}

export const revenuecatWebhookRouter = createRevenuecatWebhookRouter();
