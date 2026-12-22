/**
 * Cron routes (Stagewell 1.0.20, docs/SUBSCRIPTION_OFFER_STRATEGY_2026-12-14.md §4.4).
 *
 *   POST /api/cron/monthly-grants     annual Pro (professional_annual_119): 50 credits a month,
 *                                     months 2..12 of each paid year. Month 1 is granted by the
 *                                     RevenueCat webhook on INITIAL_PURCHASE / RENEWAL.
 *   POST /api/cron/renewal-notices    California B&P §17602 notice, sent once 3 days before an
 *                                     intro month ($4.99) renews at the full $19 price.
 *
 * Both are meant to run DAILY from a Railway cron service (or any scheduler) with the shared
 * secret in `x-cron-secret` (or Authorization, raw or Bearer; constant-time compare). Both
 * accept `?dry=1` to report without writing or sending.
 *
 * Idempotency (a run can be repeated any number of times a day):
 *   monthly-grants  key = monthly_grant:professional:annual:<anchor rc event id>:<month index>.
 *                   The anchor is the newest PRODUCTION INITIAL_PURCHASE / RENEWAL webhook row for
 *                   the annual SKU; the month index is whole calendar months since its purchase.
 *                   Index 0 = the webhook's own grant; the cron grants 1..11; at 12 the RENEWAL
 *                   webhook re-anchors. Checked in the ledger before the RPC; the RPC's unique
 *                   index and 20-day guard are the second and third lines of defence.
 *   renewal-notices key = intro_renewal:<rc event id of the INTRO INITIAL_PURCHASE>, UNIQUE in
 *                   public.notices. The row is written BEFORE the send ('queued'), then marked
 *                   'sent' or 'failed'; failed rows retry on later runs, at most 3 attempts.
 *
 * Anchors and intro periods are read from webhook_events (server-written) rather than from a
 * client-writable profiles column, so no app build can move its own grant schedule.
 *
 * Privacy: user ids are logged as fp(); the recipient address is never logged nor stored.
 */
import { Hono } from "hono";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "../env";
import { getSupabaseAdmin } from "../lib/supabase-admin";
import { postDiscordAlert } from "../lib/alerts";
import { buildIntroRenewalNotice, resendSender, type NoticeSender } from "../lib/notice-email";
import { authorized, fp, PRO_ANNUAL_PRODUCT_ID, PRO_MONTHLY_PRODUCT_ID } from "./webhook-revenuecat";

// ─── Tunables ─────────────────────────────────────────────────────────────────

/** Months the cron grants after the anchor (index 0 is the webhook's grant). */
export const ANNUAL_CRON_MONTHS = { first: 1, last: 11 } as const;
/** Send when the intro period ends within this many days (daily cron → goes out 3-4 days before). */
export const NOTICE_LEAD_MAX_DAYS = 4;
/** §17602 wants at least 3 days; a notice inside that is still sent, flagged `late`. */
export const NOTICE_LEAD_MIN_DAYS = 3;
/** Intro purchases older than this are not scanned (an intro month is 1 month). */
const INTRO_SCAN_DAYS = 60;
const MAX_SEND_ATTEMPTS = 3;
const DAY_MS = 86_400_000;
const PAID_PLANS = new Set(["professional", "scale", "unlimited", "starter", "pro", "brokerage"]);

// ─── Deps ─────────────────────────────────────────────────────────────────────

export interface CronDeps {
  getSupabase: () => SupabaseClient | null;
  getSecret: () => string | undefined;
  isProduction: () => boolean;
  now: () => number;
  /** null → notices are queued (status 'queued', channel 'manual') and an operator alert fires. */
  sender: () => NoticeSender | null;
  alert: (message: string) => Promise<boolean>;
}

const defaultDeps: CronDeps = {
  getSupabase: getSupabaseAdmin,
  getSecret: () => env.CRON_SECRET,
  isProduction: () => env.NODE_ENV === "production",
  now: () => Date.now(),
  sender: () => resendSender(),
  alert: postDiscordAlert,
};

function log(level: "info" | "warn" | "error", step: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ evt: "cron", step, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

const finiteMs = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? ms : null);
const parseMs = (iso: unknown) => { const t = typeof iso === "string" ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };

// ─── Month arithmetic ─────────────────────────────────────────────────────────

/**
 * Whole calendar months (UTC) from `anchorMs` to `nowMs`, clamping the anniversary day to
 * the last day of shorter months (Jan 31 → Feb 28 → Mar 31). Never negative, never NaN.
 */
export function monthIndexSince(anchorMs: number, nowMs: number): number {
  if (!Number.isFinite(anchorMs) || !Number.isFinite(nowMs) || nowMs < anchorMs) return 0;
  const a = new Date(anchorMs);
  const n = new Date(nowMs);
  let months = (n.getUTCFullYear() - a.getUTCFullYear()) * 12 + (n.getUTCMonth() - a.getUTCMonth());
  const daysInNowMonth = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).getUTCDate();
  const anniversaryDay = Math.min(a.getUTCDate(), daysInNowMonth);
  if (n.getUTCDate() < anniversaryDay) months -= 1;
  return Math.max(0, months);
}

// ─── Router ───────────────────────────────────────────────────────────────────

type Counter = Record<string, number>;
const bump = (c: Counter, k: string) => { c[k] = (c[k] ?? 0) + 1; };

export function createCronRouter(deps: CronDeps = defaultDeps) {
  const router = new Hono();

  // Shared auth for every cron route. Same shape as the RevenueCat webhook: secret required in
  // production (503 when unset), skipped with a warning in dev.
  router.use("*", async (c, next) => {
    if (c.req.method !== "POST") return c.notFound();
    const secret = deps.getSecret();
    if (secret) {
      const header = c.req.header("x-cron-secret") ?? c.req.header("Authorization");
      if (!authorized(header, secret)) {
        log("warn", "auth_rejected", { path: c.req.path, has_header: Boolean(header) });
        return c.json({ error: "Unauthorized" }, 401);
      }
    } else if (deps.isProduction()) {
      log("error", "auth_unconfigured", { path: c.req.path });
      return c.json({ error: "Cron secret not configured" }, 503);
    } else {
      log("warn", "auth_skipped_dev", { path: c.req.path });
    }
    await next();
  });

  // ── monthly-grants ───────────────────────────────────────────────────────
  router.post("/monthly-grants", async (c) => {
    const supabase = deps.getSupabase();
    if (!supabase) return c.json({ error: "Supabase not configured" }, 503);
    const dry = c.req.query("dry") === "1";
    const nowMs = deps.now();
    const skipped: Counter = {};
    let granted = 0;
    let wouldGrant = 0;

    const { data: profiles, error: pErr } = await supabase
      .from("profiles")
      .select("user_id, plan, subscription_product_id, subscription_expires_at")
      .eq("subscription_product_id", PRO_ANNUAL_PRODUCT_ID)
      .gt("subscription_expires_at", new Date(nowMs).toISOString());
    if (pErr) { log("error", "profiles_lookup", { code: pErr.code }); return c.json({ error: "Database error" }, 500); }

    const candidates = ((profiles ?? []) as Array<Record<string, unknown>>).filter((p) => PAID_PLANS.has(String(p.plan ?? "").toLowerCase()));

    for (const p of candidates) {
      const userId = String(p.user_id);
      const ctx = { user: fp(userId) };

      // Anchor: newest PRODUCTION INITIAL_PURCHASE / RENEWAL for the annual SKU that was applied.
      // webhook_events has no created_at; processed_at is its insert time (default now(), re-set when a failed event is retried).
      const { data: anchors, error: aErr } = await supabase
        .from("webhook_events")
        .select("event_id, event_type, payload, processed_at")
        .eq("user_id", userId)
        .eq("product_id", PRO_ANNUAL_PRODUCT_ID)
        .eq("environment", "PRODUCTION")
        .in("event_type", ["INITIAL_PURCHASE", "RENEWAL"])
        .is("error", null)
        .order("processed_at", { ascending: false })
        .limit(5);
      if (aErr) { log("error", "anchor_lookup", { ...ctx, code: aErr.code }); bump(skipped, "lookup_error"); continue; }

      let anchor: { eventId: string; purchasedMs: number } | null = null;
      for (const row of (anchors ?? []) as Array<Record<string, unknown>>) {
        const payload = (row.payload ?? {}) as Record<string, unknown>;
        const ms = finiteMs(payload.purchased_at_ms) ?? finiteMs(payload.event_timestamp_ms) ?? parseMs(row.processed_at);
        if (ms === null || typeof row.event_id !== "string") continue;
        if (!anchor || ms > anchor.purchasedMs) anchor = { eventId: row.event_id, purchasedMs: ms };
      }
      if (!anchor) { log("warn", "no_anchor", ctx); bump(skipped, "no_anchor"); continue; }

      const index = monthIndexSince(anchor.purchasedMs, nowMs);
      if (index < ANNUAL_CRON_MONTHS.first) { bump(skipped, "not_due"); continue; }
      if (index > ANNUAL_CRON_MONTHS.last) { log("info", "period_complete", { ...ctx, index }); bump(skipped, "period_complete"); continue; }

      const eventKey = `annual:${anchor.eventId}:${index}`;
      const requestId = `monthly_grant:professional:${eventKey}`;
      const { data: existing, error: lErr } = await supabase
        .from("credit_ledger")
        .select("id")
        .eq("user_id", userId)
        .filter("meta->>request_id", "eq", requestId)
        .limit(1);
      if (lErr) { log("error", "ledger_lookup", { ...ctx, code: lErr.code }); bump(skipped, "lookup_error"); continue; }
      if ((existing ?? []).length > 0) { bump(skipped, "already_granted"); continue; }

      if (dry) { wouldGrant += 1; log("info", "would_grant", { ...ctx, index, anchor: anchor.eventId.slice(0, 40) }); continue; }

      const { data: result, error: gErr } = await supabase.rpc("server_grant_subscription_credits", {
        p_user_id: userId, p_plan: "professional", p_event_id: eventKey,
      });
      if (gErr) { log("error", "grant_failed", { ...ctx, index, code: gErr.code }); bump(skipped, "rpc_error"); continue; }
      const r = (result ?? {}) as { granted?: boolean; reason?: string; delta?: number };
      if (r.granted) {
        granted += 1;
        log("info", "granted", { ...ctx, index, delta: r.delta ?? null, anchor: anchor.eventId.slice(0, 40) });
      } else {
        bump(skipped, "rpc_not_granted");
        log("info", "not_granted", { ...ctx, index, reason: r.reason ?? null });
      }
    }

    log("info", "monthly_grants_done", { checked: candidates.length, granted, would_grant: wouldGrant, skipped, dry });
    return c.json({ ok: true, dry, checked: candidates.length, granted, would_grant: wouldGrant, skipped });
  });

  // ── renewal-notices ──────────────────────────────────────────────────────
  router.post("/renewal-notices", async (c) => {
    const supabase = deps.getSupabase();
    if (!supabase) return c.json({ error: "Supabase not configured" }, 503);
    const dry = c.req.query("dry") === "1";
    const nowMs = deps.now();
    const sender = deps.sender();
    const skipped: Counter = {};
    let sent = 0, queued = 0, failed = 0, wouldSend = 0, markErrors = 0;

    // Intro periods of the monthly Pro SKU in the last 60 days that were applied to a profile.
    const { data: events, error: eErr } = await supabase
      .from("webhook_events")
      .select("event_id, user_id, payload, processed_at")
      // RENEWAL too: RC reports an intro month on an Apple ID that subscribed before (lapsed
      // resubscribe, or a receipt moved by TRANSFER) as RENEWAL with period_type INTRO (2026-12-21).
      .in("event_type", ["INITIAL_PURCHASE", "RENEWAL"])
      .eq("product_id", PRO_MONTHLY_PRODUCT_ID)
      .eq("environment", "PRODUCTION")
      .is("error", null)
      .filter("payload->>period_type", "eq", "INTRO")
      .gte("processed_at", new Date(nowMs - INTRO_SCAN_DAYS * DAY_MS).toISOString());
    if (eErr) { log("error", "intro_lookup", { code: eErr.code }); return c.json({ error: "Database error" }, 500); }

    const intros = ((events ?? []) as Array<Record<string, unknown>>).filter((e) => typeof e.user_id === "string" && typeof e.event_id === "string");

    for (const e of intros) {
      const userId = String(e.user_id);
      const eventId = String(e.event_id);
      const ctx = { user: fp(userId), event: eventId.slice(0, 40) };
      const payload = (e.payload ?? {}) as Record<string, unknown>;
      const renewsMs = finiteMs(payload.expiration_at_ms);
      if (renewsMs === null) { bump(skipped, "no_expiry"); continue; }
      const remainingMs = renewsMs - nowMs;
      if (remainingMs <= 0) { bump(skipped, "expired"); continue; }
      if (remainingMs > NOTICE_LEAD_MAX_DAYS * DAY_MS) { bump(skipped, "not_due"); continue; }
      const leadDays = Math.floor(remainingMs / DAY_MS);
      const late = remainingMs < NOTICE_LEAD_MIN_DAYS * DAY_MS;

      const requestId = `intro_renewal:${eventId}`;
      const { data: prior, error: nErr } = await supabase.from("notices").select("id, status, meta").eq("request_id", requestId).maybeSingle();
      if (nErr) { log("error", "notice_lookup", { ...ctx, code: nErr.code }); bump(skipped, "lookup_error"); continue; }
      const priorRow = prior as { id: number; status: string; meta?: Record<string, unknown> } | null;
      if (priorRow?.status === "sent") { bump(skipped, "already_sent"); continue; }
      // A claim was written and the outcome never confirmed: the email may have gone out, so never send again.
      if (priorRow?.status === "queued" && priorRow.meta?.send_started_at) { bump(skipped, "send_unconfirmed"); continue; }
      const attempts = Number(priorRow?.meta?.attempts ?? 0);
      if (priorRow?.status === "failed" && attempts >= MAX_SEND_ATTEMPTS) { bump(skipped, "gave_up"); continue; }

      // Still the same subscription, still renewing, still on the monthly SKU?
      const { data: profile, error: pErr } = await supabase
        .from("profiles")
        .select("plan, subscription_product_id, subscription_expires_at, subscription_will_renew")
        .eq("user_id", userId)
        .maybeSingle();
      if (pErr) { log("error", "profile_lookup", { ...ctx, code: pErr.code }); bump(skipped, "lookup_error"); continue; }
      const prof = (profile ?? null) as { plan?: string; subscription_product_id?: string | null; subscription_expires_at?: string | null; subscription_will_renew?: boolean | null } | null;
      if (!prof || !PAID_PLANS.has(String(prof.plan ?? "").toLowerCase())) { bump(skipped, "not_paid"); continue; }
      if (prof.subscription_product_id !== PRO_MONTHLY_PRODUCT_ID) { bump(skipped, "product_changed"); continue; }
      if (prof.subscription_will_renew === false) { bump(skipped, "cancelled"); continue; }
      const profExpiry = parseMs(prof.subscription_expires_at);
      if (profExpiry !== null && Math.abs(profExpiry - renewsMs) > DAY_MS) { bump(skipped, "period_changed"); continue; }

      if (dry) { wouldSend += 1; log("info", "would_send", { ...ctx, lead_days: leadDays, late }); continue; }

      // Recipient (auth.users via the admin API). Never logged, never stored.
      const { data: userData, error: uErr } = await supabase.auth.admin.getUserById(userId);
      const email = uErr ? null : (userData?.user?.email ?? null);

      const { data: balance } = await supabase.rpc("get_user_credit_balance", { p_user_id: userId });
      const banked = typeof balance === "number" ? balance : Number(balance ?? 0);
      const message = buildIntroRenewalNotice({ renewsAt: new Date(renewsMs), bankedCredits: Number.isFinite(banked) ? banked : 0, now: new Date(nowMs) });
      const baseMeta = { product_id: PRO_MONTHLY_PRODUCT_ID, lead_days: leadDays, late, attempts };

      // Write first ('queued'), then send, then mark: a crash between the two leaves a visible row.
      let rowId = priorRow?.id ?? null;
      if (rowId === null) {
        const { error: iErr } = await supabase.from("notices").insert({
          user_id: userId, kind: "intro_renewal", request_id: requestId, due_at: new Date(renewsMs).toISOString(),
          channel: sender && email ? sender.channel : "manual", status: "queued", sent_at: null, meta: baseMeta,
        });
        if (iErr) {
          if (iErr.code === "23505") { bump(skipped, "already_sent"); continue; } // raced with another run
          log("error", "notice_insert", { ...ctx, code: iErr.code }); bump(skipped, "write_error"); continue;
        }
        const { data: inserted } = await supabase.from("notices").select("id").eq("request_id", requestId).maybeSingle();
        rowId = (inserted as { id: number } | null)?.id ?? null;
      }
      if (rowId === null) { markErrors += 1; log("error", "notice_mark_failed", { ...ctx, stage: "row_id" }); continue; }

      if (!sender || !email) {
        const reason = !email ? "no_email" : "no_sender";
        const { error: qErr } = await supabase.from("notices").update({ status: "queued", channel: "manual", meta: { ...baseMeta, reason } }).eq("id", rowId);
        if (qErr) { markErrors += 1; log("error", "notice_mark_failed", { ...ctx, stage: "queued", code: qErr.code }); }
        queued += 1;
        log("warn", "notice_queued", { ...ctx, reason, lead_days: leadDays, late });
        continue;
      }

      // Claim before sending: if this write fails nothing is sent; if the post-send write fails the claim still blocks a resend.
      const { error: cErr } = await supabase.from("notices").update({ status: "queued", channel: sender.channel, meta: { ...baseMeta, send_started_at: new Date(nowMs).toISOString() } }).eq("id", rowId);
      if (cErr) { markErrors += 1; log("error", "notice_mark_failed", { ...ctx, stage: "claim", code: cErr.code }); continue; }
      const ok = await sender.send(email, message);
      const nextAttempts = attempts + 1;
      if (ok) {
        sent += 1;
        const { error: sErr } = await supabase.from("notices").update({ status: "sent", channel: sender.channel, sent_at: new Date(nowMs).toISOString(), meta: { ...baseMeta, attempts: nextAttempts, sender: sender.name } }).eq("id", rowId);
        if (sErr) { markErrors += 1; log("error", "notice_mark_failed", { ...ctx, stage: "sent", code: sErr.code }); }
        log("info", "notice_sent", { ...ctx, lead_days: leadDays, late, sender: sender.name });
      } else {
        failed += 1;
        const { error: fErr } = await supabase.from("notices").update({ status: "failed", channel: sender.channel, meta: { ...baseMeta, attempts: nextAttempts, sender: sender.name } }).eq("id", rowId);
        if (fErr) { markErrors += 1; log("error", "notice_mark_failed", { ...ctx, stage: "failed", code: fErr.code }); }
        log("error", "notice_failed", { ...ctx, attempts: nextAttempts, sender: sender.name });
      }
    }

    if (queued > 0) {
      await deps.alert(`Stagewell: ${queued} intro renewal notice${queued === 1 ? "" : "s"} queued and NOT sent (no email sender configured or no address on file). Send them manually within the §17602 window: see public.notices where status = 'queued' (after a manual send set status = 'sent', or the cron may send it again once a sender is configured).`);
    }
    if (markErrors > 0) {
      await deps.alert(`Stagewell: ${markErrors} intro renewal notice status write${markErrors === 1 ? "" : "s"} failed (public.notices). Rows with meta.send_started_at and status 'queued' may already have been emailed: check them by hand and set status = 'sent' or clear send_started_at. The cron will not resend them.`);
    }
    log("info", "renewal_notices_done", { checked: intros.length, sent, queued, failed, would_send: wouldSend, mark_errors: markErrors, skipped, dry });
    return c.json({ ok: true, dry, checked: intros.length, sent, queued, failed, would_send: wouldSend, mark_errors: markErrors, skipped });
  });

  return router;
}

export const cronRouter = createCronRouter();
