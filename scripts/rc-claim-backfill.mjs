#!/usr/bin/env node
/**
 * rc-claim-backfill.mjs — DRY RUN ONLY. Never writes anywhere.
 *
 * Audit 2026-11-05 H1: paying RevenueCat customers whose app user id is a
 * $RCAnonymousID with no profile link. This script gathers the evidence that
 * could tie each anonymous id to a Supabase profile and prints:
 *   - what RevenueCat knows about the customer (first/last seen, purchases, aliases if reachable)
 *   - what our DB knows (webhook aliases, existing claims, nearby sign-ups)
 *   - a proposed mapping ONLY where the evidence is exact (a UUID alias or an existing claim)
 *   - the INSERT/UPDATE SQL and its rollback, as text, for Dillon's approval
 *   - which payers cannot be matched with evidence
 *
 * Reads:  Supabase management API (SQL, SELECT statements only — asserted before every call)
 *         RevenueCat v1 /subscribers (public SDK key, read-only) and, if RC_PROJECT_ID is set
 *         and the secret key has customer_information:customers:read, v2 aliases.
 * Secrets are read from files inside this process and never printed; only
 * key prefix + sha256 fingerprints are shown.
 *
 * Ids are masked in ALL output (human and --json), including the proposed SQL: an
 * $RCAnonymousID shows its first 8 hex chars + a sha256 prefix, a UUID its first 8
 * chars. Anyone holding a full anonymous id can read that RC customer with the public
 * SDK key (Checker r1 LOW-1), so the full ids are taken from the RC dashboard / the
 * profiles table by the human applying a proposal, never from this report.
 *
 * RC v1 GET /subscribers/{id} CREATES the customer when it does not exist (Checker r1
 * LOW-2), so every id — from --id or from our own webhook_events — must match
 * $RCAnonymousID:<32 hex> before it is sent to RevenueCat. A typo exits 2 before any
 * network call; a non-matching id found in the DB is reported and skipped.
 *
 * Usage:  node scripts/rc-claim-backfill.mjs [--days 3] [--id '$RCAnonymousID:…'] [--json]
 *   --days  window (± days) around RC first_seen / first purchase for sign-up candidates (default 3)
 *   --id    restrict to one anonymous id (repeatable); default = every unlinked anonymous payer in webhook_events
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const HOME = homedir();
const ROOT = process.env.STAGEWELL_ROOT || join(HOME, "projects/stagewell");
const CRED = process.env.CREDENTIALS_FILE || join(HOME, ".openclaw/workspace/memory/shared/credentials.md");
const SUPABASE_REF = process.env.SUPABASE_REF || "gkhpqkgzukfgssegzljg";
const RC_PROJECT_ID = process.env.RC_PROJECT_ID || null;

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt; };
const WINDOW_DAYS = Number(flag("--days", "3"));
const ONLY_IDS = argv.flatMap((a, i) => (a === "--id" && argv[i + 1] ? [argv[i + 1]] : []));
const JSON_OUT = argv.includes("--json");

// ─── secrets (never printed; loaded lazily, after argument validation) ───────
const readOpt = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const fpSecret = (s) => (s ? `${s.slice(0, 4)}… sha256:${createHash("sha256").update(s).digest("hex").slice(0, 12)}` : "missing");
let secrets = null;
function loadSecrets() {
  secrets ??= {
    supabasePat: (readOpt(CRED).match(/sbp_[A-Za-z0-9]+/) || [])[0] || process.env.SUPABASE_ACCESS_TOKEN || "",
    rcPublic: (readOpt(join(ROOT, "app/.env")).match(/^EXPO_PUBLIC_REVENUECAT_APPLE_KEY=["']?([^"'\s]+)/m) || [])[1] || process.env.RC_PUBLIC_KEY || "",
    rcSecret: (readOpt(CRED).match(/## RevenueCat[\s\S]*?`(sk_[A-Za-z0-9]+)`/) || [])[1] || process.env.RC_SECRET_KEY || "",
  };
  return secrets;
}

// ─── helpers ─────────────────────────────────────────────────────────────────
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The only shape this script will ever send to RevenueCat. Anything else could create a phantom customer. */
export const ANON_ID_RE = /^\$RCAnonymousID:[0-9a-f]{32}$/;
export const isAnonId = (id) => typeof id === "string" && ANON_ID_RE.test(id);
const sha10 = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 10);
/** Log-safe fingerprint (matches fp() in the webhook route). */
export const fpId = (id) => (!id ? null : UUID_RE.test(id) ? `uuid:${id.slice(0, 8)}` : `anon:${sha10(id)}`);
/**
 * Masked id for every output path: first 8 chars of the random part + sha256 prefix.
 *   $RCAnonymousID:2a6059a7… (anon:11748f729b)   |   2b86f63d… (uuid)   |   <other>: anon:<sha256>
 */
export const maskId = (id) => {
  if (!id) return null;
  const s = String(id);
  if (isAnonId(s)) return `$RCAnonymousID:${s.slice(15, 23)}… (anon:${sha10(s)})`;
  if (UUID_RE.test(s)) return `${s.slice(0, 8)}… (uuid)`;
  return `anon:${sha10(s)}`;
};
/** SQL-literal placeholder that cannot be executed by accident and never carries the full id. */
const sqlMasked = (id) => `'<${maskId(id)} — full id from RC dashboard / profiles>'`;
const maskEmail = (e) => { if (!e || !e.includes("@")) return e ? "***" : null; const [u, d] = e.split("@"); return `${u.slice(0, 2)}***@${d}`; };
const iso = (x) => (x ? new Date(x).toISOString() : null);
const hours = (a, b) => (a && b ? Math.abs(Date.parse(a) - Date.parse(b)) / 36e5 : null);
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function fetchJson(url, opts = {}, timeoutMs = 20_000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, ok: r.ok, json, text: text.slice(0, 300) };
  } finally { clearTimeout(t); }
}

/** SELECT-only guard: refuses anything that is not a single SELECT/WITH statement. */
export function assertReadOnly(query) {
  const q = query.trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(q)) throw new Error("refusing non-SELECT query");
  if (q.includes(";")) throw new Error("refusing multi-statement query");
  if (/\b(insert|update|delete|alter|drop|create|truncate|grant|revoke|copy|call|do)\b/i.test(q.replace(/'[^']*'/g, ""))) {
    throw new Error("refusing query with a write keyword");
  }
  return q;
}
async function sql(query) {
  const q = assertReadOnly(query);
  const r = await fetchJson(`https://api.supabase.com/v1/projects/${SUPABASE_REF}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secrets.supabasePat}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: q }),
  }, 30_000);
  if (!r.ok) throw new Error(`supabase sql HTTP ${r.status}: ${r.text}`);
  return Array.isArray(r.json) ? r.json : [];
}

async function rcSubscriber(appUserId) {
  if (!isAnonId(appUserId)) return { error: "id does not match $RCAnonymousID:<32 hex>; not sent to RevenueCat (GET would create a phantom customer)" };
  if (!secrets.rcPublic) return { error: "RC public key not found (app/.env EXPO_PUBLIC_REVENUECAT_APPLE_KEY)" };
  const r = await fetchJson(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${secrets.rcPublic}`, "X-Platform": "ios" },
  });
  if (!r.ok) return { error: `RC v1 HTTP ${r.status}` };
  const s = r.json?.subscriber || {};
  const subs = Object.entries(s.subscriptions || {}).map(([product, v]) => ({
    product, store: v.store, is_sandbox: v.is_sandbox ?? (v.store === "sandbox"),
    original_purchase: iso(v.original_purchase_date), purchase: iso(v.purchase_date), expires: iso(v.expires_date),
    unsubscribed_at: iso(v.unsubscribe_detected_at), billing_issue_at: iso(v.billing_issues_detected_at), refunded_at: iso(v.refunded_at),
    ownership: v.ownership_type, period: v.period_type,
  })).sort((a, b) => Date.parse(a.original_purchase || 0) - Date.parse(b.original_purchase || 0));
  const attrs = s.subscriber_attributes || {};
  return {
    original_app_user_id: s.original_app_user_id, first_seen: iso(s.first_seen), last_seen: iso(s.last_seen),
    management_url: s.management_url ? "present" : null,
    entitlements: Object.fromEntries(Object.entries(s.entitlements || {}).map(([k, v]) => [k, { product: v.product_identifier, expires: iso(v.expires_date) }])),
    subscriptions: subs,
    attribute_keys: Object.keys(attrs),
    attr_email_masked: attrs.$email?.value ? maskEmail(attrs.$email.value) : null,
    attr_apple_refresh: Boolean(attrs.$appleRefreshToken), attr_idfv: Boolean(attrs.$idfv), attr_idfa: Boolean(attrs.$idfa),
  };
}

async function rcAliases(appUserId) {
  if (!isAnonId(appUserId)) return { error: "id does not match $RCAnonymousID:<32 hex>; not sent to RevenueCat" };
  if (!RC_PROJECT_ID) return { skipped: "RC_PROJECT_ID not set (the v2 secret key lacks project_configuration:projects:read, so the id cannot be discovered; copy it from the RC dashboard URL app.revenuecat.com/projects/<id>)" };
  if (!secrets.rcSecret) return { skipped: "RC secret key not found in credentials.md" };
  const r = await fetchJson(`https://api.revenuecat.com/v2/projects/${encodeURIComponent(RC_PROJECT_ID)}/customers/${encodeURIComponent(appUserId)}/aliases`, {
    headers: { Authorization: `Bearer ${secrets.rcSecret}` },
  });
  if (!r.ok) return { error: `RC v2 aliases HTTP ${r.status}: ${r.json?.message || r.text}` };
  return { aliases: (r.json?.items || []).map((a) => a.id).filter(Boolean) };
}

// ─── main ────────────────────────────────────────────────────────────────────
/** Exit 2 before anything is read or fetched when an --id is not an RC anonymous id. */
export function validateOnlyIds(ids) {
  const bad = ids.filter((id) => !isAnonId(id));
  if (bad.length === 0) return;
  const err = new Error(`invalid --id (${bad.length}): must match $RCAnonymousID:<32 lowercase hex>; got ${bad.map(maskId).join(", ")}. Nothing was read or sent.`);
  err.exitCode = 2;
  throw err;
}

async function main() {
  validateOnlyIds(ONLY_IDS);
  loadSecrets();
  const out = { generated_at: new Date().toISOString(), mode: "DRY RUN — nothing written", window_days: WINDOW_DAYS, keys: {
    supabase_pat: fpSecret(secrets.supabasePat), rc_public: fpSecret(secrets.rcPublic), rc_secret: fpSecret(secrets.rcSecret), rc_project_id: RC_PROJECT_ID ? "set" : "unset",
  }, payers: [], proposed_sql: [], rollback_sql: [], unmatched: [], skipped_ids: [] };
  if (!secrets.supabasePat) throw new Error("Supabase PAT (sbp_…) not found in credentials file");

  // 1. Unlinked anonymous payers from webhook_events (PRODUCTION, never resolved to a user).
  const anonRows = await sql(`
    select payload->>'app_user_id' as app_user_id,
           min(processed_at)::text as first_event, max(processed_at)::text as last_event,
           count(*)::int as events,
           array_agg(distinct event_type) as event_types,
           array_agg(distinct product_id) filter (where product_id is not null) as products,
           max(error) as last_error
      from public.webhook_events
     where environment = 'PRODUCTION' and user_id is null and payload->>'app_user_id' like '$RCAnonymousID:%'
     group by 1 order by 2`);
  // Ids that came out of our own DB are validated too: only the exact RC shape is ever sent to RC.
  const wanted = ONLY_IDS.length ? ONLY_IDS : anonRows.map((r) => r.app_user_id);
  const ids = wanted.filter(isAnonId);
  out.skipped_ids = wanted.filter((id) => !isAnonId(id)).map((id) => ({ id: maskId(id), reason: "not an $RCAnonymousID:<32 hex>; never sent to RevenueCat" }));
  const byId = Object.fromEntries(anonRows.map((r) => [r.app_user_id, r]));

  // 2. Aliases RC put in any webhook payload for these ids, and existing claims.
  const aliasRows = ids.length ? await sql(`
    select payload->>'app_user_id' as app_user_id, a.alias
      from public.webhook_events, jsonb_array_elements_text(coalesce(payload->'aliases','[]'::jsonb)) as a(alias)
     where payload->>'app_user_id' in (${ids.map(sqlStr).join(",")})
     group by 1, 2`) : [];
  const claimRows = ids.length ? await sql(`
    select c.rc_app_user_id, c.supabase_user_id::text as supabase_user_id, c.created_at::text as created_at,
           (p.user_id is not null) as has_profile, p.plan
      from public.subscription_claims c left join public.profiles p on p.user_id = c.supabase_user_id
     where c.rc_app_user_id in (${ids.map(sqlStr).join(",")})`) : [];

  // 3. Profiles already linked to a paid RC customer (so they are not proposed twice).
  const linkedPaid = await sql(`
    select p.user_id::text as user_id, p.plan, p.subscription_product_id, p.subscription_expires_at::text as expires
      from public.profiles p where p.plan <> 'free'`);
  const linkedSet = new Set(linkedPaid.map((r) => r.user_id));

  for (const id of ids) {
    const row = byId[id] || {};
    const rc = await rcSubscriber(id);
    const v2 = await rcAliases(id);
    const webhookAliases = aliasRows.filter((r) => r.app_user_id === id).map((r) => r.alias).filter((a) => a !== id);
    const claims = claimRows.filter((r) => r.rc_app_user_id === id);
    const uuidAliases = [...new Set([...(v2.aliases || []), ...webhookAliases].filter((a) => UUID_RE.test(a)))].map((a) => a.toLowerCase());

    const prodSubs = (rc.subscriptions || []).filter((s) => !s.is_sandbox);
    const firstPurchase = prodSubs[0]?.original_purchase || null;
    const live = prodSubs.filter((s) => s.expires && Date.parse(s.expires) > Date.now()).sort((a, b) => Date.parse(b.expires) - Date.parse(a.expires))[0] || null;

    // Sign-ups within ± WINDOW_DAYS of RC first_seen or first purchase, plus profile state.
    const anchors = [rc.first_seen, firstPurchase].filter(Boolean);
    let candidates = [];
    if (anchors.length) {
      const conds = anchors.map((a) => `u.created_at between ${sqlStr(a)}::timestamptz - interval '${WINDOW_DAYS} days' and ${sqlStr(a)}::timestamptz + interval '${WINDOW_DAYS} days'`).join(" or ");
      candidates = await sql(`
        select u.id::text as user_id, u.email, u.created_at::text as created_at, u.last_sign_in_at::text as last_sign_in,
               coalesce(u.raw_app_meta_data->>'provider','') as provider,
               (p.user_id is not null) as has_profile, p.plan, p.subscription_product_id, p.subscription_expires_at::text as expires,
               (select count(*) from public.images i where i.user_id = u.id)::int as images
          from auth.users u left join public.profiles p on p.user_id = u.id
         where ${conds}
         order by u.created_at`);
    }
    // Exact evidence: a UUID alias with a profile, or an existing claim with a profile.
    let profileAliases = [];
    if (uuidAliases.length) {
      profileAliases = await sql(`select user_id::text as user_id, plan from public.profiles where user_id in (${uuidAliases.map(sqlStr).join(",")})`);
    }
    const exact = profileAliases.length === 1 ? { user_id: profileAliases[0].user_id, basis: "uuid_alias" }
      : claims.length === 1 && claims[0].has_profile ? { user_id: claims[0].supabase_user_id, basis: "existing_claim" }
      : null;

    const payer = {
      app_user_id_masked: maskId(id),
      webhook: { events: row.events ?? 0, first_event: row.first_event ?? null, last_event: row.last_event ?? null, types: row.event_types ?? [], products: row.products ?? [], last_error: row.last_error ?? null, aliases: webhookAliases.map(maskId) },
      revenuecat: rc.error ? { error: rc.error } : {
        original_app_user_id_fp: fpId(rc.original_app_user_id), first_seen: rc.first_seen, last_seen: rc.last_seen,
        entitlements: rc.entitlements, production_subscriptions: prodSubs, live_subscription: live,
        attribute_keys: rc.attribute_keys, attr_email_masked: rc.attr_email_masked,
        attr_idfv: rc.attr_idfv, attr_idfa: rc.attr_idfa, attr_apple_refresh: rc.attr_apple_refresh,
      },
      rc_v2_aliases: v2.aliases ? { aliases: v2.aliases.map(maskId) } : v2,
      existing_claims: claims.map((c) => ({ supabase_user: maskId(c.supabase_user_id), has_profile: c.has_profile, plan: c.plan, created_at: c.created_at })),
      signup_candidates: candidates.map((c) => ({
        user_id: maskId(c.user_id), email: maskEmail(c.email), provider: c.provider, created_at: c.created_at, last_sign_in: c.last_sign_in,
        has_profile: c.has_profile, plan: c.plan, images: c.images, already_linked_paid: linkedSet.has(c.user_id),
        hours_from_first_seen: hours(c.created_at, rc.first_seen), hours_from_first_purchase: hours(c.created_at, firstPurchase),
      })),
      verdict: null,
    };

    if (!live) {
      payer.verdict = { match: false, reason: "no live production subscription in RevenueCat; nothing to backfill (expired/refunded periods are never written)" };
      out.unmatched.push({ id: maskId(id), reason: payer.verdict.reason });
    } else if (exact) {
      payer.verdict = { match: true, basis: exact.basis, user_id: maskId(exact.user_id) };
      const plan = /unlimited/i.test(live.product) ? "unlimited" : /scale/i.test(live.product) ? "scale" : "professional";
      const willRenew = !live.unsubscribed_at;
      // Ids in the proposal are masked placeholders: the human applying it fills them in from the
      // RC dashboard / profiles table, so this report can be shared without leaking a customer id.
      const idSql = sqlMasked(id), uidSql = `${sqlMasked(exact.user_id)}::uuid`;
      const evId = `'backfill:2026-11-07:<same masked id as above>'`;
      out.proposed_sql.push([
        `-- ${maskId(id)} → ${maskId(exact.user_id)} (${exact.basis}); ${live.product} until ${live.expires}; will_renew=${willRenew}`,
        `insert into public.subscription_claims (rc_app_user_id, supabase_user_id) values (${idSql}, ${uidSql}) on conflict (rc_app_user_id) do nothing;`,
        `insert into public.webhook_events (event_id, event_type, user_id, product_id, environment, payload, processed_at, error)`,
        `  values (${evId}, 'BACKFILL_CLAIM', ${uidSql}, ${sqlStr(live.product)}, 'PRODUCTION',`,
        `          jsonb_build_object('note','manual claim backfill 2026-11-07','rc_app_user_id',${idSql},'basis',${sqlStr(exact.basis)}), now(), null)`,
        `  on conflict (event_id) do nothing;`,
        `update public.profiles set plan = ${sqlStr(plan)}, subscription_product_id = ${sqlStr(live.product)}, subscription_expires_at = ${sqlStr(live.expires)}::timestamptz,`,
        `       subscription_will_renew = ${willRenew}, subscription_updated_at = now()`,
        ` where user_id = ${uidSql}`,
        `   and (plan = 'free' or subscription_expires_at is null or subscription_expires_at < ${sqlStr(live.expires)}::timestamptz); -- never lowers an existing paid state`,
      ].join("\n"));
      out.rollback_sql.push([
        `-- rollback ${maskId(id)}: restore the profile row from the pre-apply snapshot (see below), then:`,
        `delete from public.webhook_events where event_id = ${evId};`,
        `delete from public.subscription_claims where rc_app_user_id = ${idSql} and supabase_user_id = ${uidSql};`,
      ].join("\n"));
    } else {
      const strongish = payer.signup_candidates.filter((c) => c.has_profile && !c.already_linked_paid && (c.hours_from_first_purchase ?? 1e9) <= 24);
      payer.verdict = {
        match: false,
        reason: uuidAliases.length > 1 ? "more than one UUID alias with a profile (ambiguous)"
          : claims.length ? "claim exists but its user has no profile (deleted account)"
          : `no UUID alias and no claim; ${payer.signup_candidates.length} sign-up(s) within ±${WINDOW_DAYS}d are timing-only (${strongish.length} within 24h of first purchase) — timing is not evidence of identity, no write proposed`,
      };
      out.unmatched.push({ id: maskId(id), reason: payer.verdict.reason, timing_candidates: strongish.map((c) => `${c.user_id} (${c.provider}, +${c.hours_from_first_purchase?.toFixed(1)}h, ${c.images} images, plan ${c.plan})`) });
    }
    out.payers.push(payer);
  }

  // Snapshot + manual-confirmation template, always printed.
  out.pre_apply_snapshot_sql = ids.length ? [
    `-- Run BEFORE any apply and keep the output: it is the rollback for the profile updates.`,
    `select user_id, plan, subscription_product_id, subscription_expires_at, subscription_will_renew, subscription_updated_at from public.profiles where user_id in (<uids being written>);`,
    `select * from public.subscription_claims where rc_app_user_id in (${ids.map(sqlMasked).join(", ")});`,
  ].join("\n") : null;
  out.manual_confirmation_template = [
    `-- If Dillon confirms an identity out-of-band (customer email, own Apple ID > Subscriptions, RC dashboard transfer history),`,
    `-- rerun this script with RC_PROJECT_ID set (aliases) or paste the uid here. The script never guesses from timing.`,
    `-- insert into public.subscription_claims (rc_app_user_id, supabase_user_id) values ('<$RCAnonymousID:…>', '<confirmed uid>') on conflict (rc_app_user_id) do nothing;`,
  ].join("\n");

  if (JSON_OUT) { console.log(JSON.stringify(out, null, 2)); return; }

  // Human report
  console.log(`# RC claim backfill — ${out.mode} — ${out.generated_at}`);
  console.log(`keys: supabase_pat ${out.keys.supabase_pat} | rc_public ${out.keys.rc_public} | rc_secret ${out.keys.rc_secret} | RC_PROJECT_ID ${out.keys.rc_project_id}`);
  console.log(`unlinked anonymous payers in webhook_events: ${anonRows.length}${ONLY_IDS.length ? ` (restricted to ${ONLY_IDS.length})` : ""}${out.skipped_ids.length ? `; skipped ${out.skipped_ids.length} id(s) that are not $RCAnonymousID:<32 hex>` : ""}\n`);
  for (const p of out.payers) {
    console.log(`## ${p.app_user_id_masked}`);
    console.log(`webhook: ${p.webhook.events} events ${p.webhook.first_event?.slice(0, 10)} → ${p.webhook.last_event?.slice(0, 10)}; types ${JSON.stringify(p.webhook.types)}; products ${JSON.stringify(p.webhook.products)}; last_error ${p.webhook.last_error}; payload aliases (other than self): ${p.webhook.aliases.length ? p.webhook.aliases.join(", ") : "none"}`);
    const rc = p.revenuecat;
    if (rc.error) console.log(`revenuecat: ${rc.error}`);
    else {
      console.log(`revenuecat: first_seen ${rc.first_seen} last_seen ${rc.last_seen}; original ${rc.original_app_user_id_fp}; attributes ${JSON.stringify(rc.attribute_keys)} email ${rc.attr_email_masked ?? "none"}`);
      for (const s of rc.production_subscriptions) console.log(`  sub ${s.product} ${s.store} first ${s.original_purchase?.slice(0, 10)} latest ${s.purchase?.slice(0, 10)} expires ${s.expires?.slice(0, 19)} unsub ${s.unsubscribed_at?.slice(0, 10) ?? "-"} refund ${s.refunded_at?.slice(0, 10) ?? "-"}`);
      console.log(`  live: ${rc.live_subscription ? `${rc.live_subscription.product} until ${rc.live_subscription.expires}` : "none"}`);
    }
    console.log(`rc v2 aliases: ${p.rc_v2_aliases.aliases ? JSON.stringify(p.rc_v2_aliases.aliases) : (p.rc_v2_aliases.skipped || p.rc_v2_aliases.error)}`);
    console.log(`existing claims: ${p.existing_claims.length ? JSON.stringify(p.existing_claims) : "none"}`);
    console.log(`sign-ups within ±${WINDOW_DAYS}d: ${p.signup_candidates.length}`);
    for (const c of p.signup_candidates) console.log(`  ${c.user_id} ${c.provider.padEnd(6)} created ${c.created_at.slice(0, 16)} (${c.hours_from_first_purchase?.toFixed(1) ?? "?"}h from 1st purchase) last_sign_in ${c.last_sign_in?.slice(0, 10) ?? "never"} profile ${c.has_profile} plan ${c.plan ?? "-"} images ${c.images} linked_paid ${c.already_linked_paid} email ${c.email}`);
    console.log(`VERDICT: ${p.verdict.match ? `MATCH via ${p.verdict.basis} → ${p.verdict.user_id}` : `NO MATCH — ${p.verdict.reason}`}\n`);
  }
  for (const s of out.skipped_ids) console.log(`skipped: ${s.id} — ${s.reason}`);
  console.log(`## Proposed SQL (${out.proposed_sql.length} payer(s) with exact evidence) — NOT executed`);
  console.log(out.proposed_sql.length ? out.proposed_sql.join("\n\n") : "(none: no payer has a UUID alias or claim with a profile)");
  console.log(`\n## Rollback`);
  console.log(out.rollback_sql.length ? out.rollback_sql.join("\n\n") : "(nothing to roll back)");
  if (out.pre_apply_snapshot_sql) console.log(`\n## Pre-apply snapshot\n${out.pre_apply_snapshot_sql}`);
  console.log(`\n## Manual confirmation template\n${out.manual_confirmation_template}`);
  console.log(`\n## Cannot be matched with evidence: ${out.unmatched.length}`);
  for (const u of out.unmatched) console.log(`- ${u.id}: ${u.reason}${u.timing_candidates?.length ? `\n    timing-only candidates (NOT proposed): ${u.timing_candidates.join("; ")}` : ""}`);
}

// Run only when executed directly; importing (tests) just exposes the helpers above.
const isMain = import.meta.main ?? (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href);
if (isMain) {
  main().catch((err) => { console.error(`rc-claim-backfill failed: ${err.message}`); process.exit(err.exitCode ?? 1); });
}
