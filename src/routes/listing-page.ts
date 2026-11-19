/**
 * Public, shareable listing page: GET /l/:listingId  (1.0.19 item 4)
 *
 * Server-rendered HTML (no auth, no React) showing every staged room in a
 * listing as a before/after slider, with the listing agent's card (name,
 * brokerage, license number, phone from `profiles`; placeholders when empty),
 * a "virtually staged" statement and a link to the unaltered original next to
 * every staged photo. The listing UUID is the share secret: anyone with the
 * link can view the photos, nobody can enumerate listings. The page is
 * `noindex` (meta + header) until an opt-in "public" switch exists (1.0.20).
 *
 * Out of scope here, on purpose: lead form, outbound email, view counter in
 * the app (1.0.20, Tier A). Views are logged as one `listing_event` line.
 *
 * Photos live in the private `stagewell` bucket, so the page never embeds
 * storage URLs directly. It points at GET /l/:listingId/img/:imageId/:kind,
 * which checks the image belongs to the listing and either 302s to a
 * short-lived signed URL (paid plans, and every original) or, for free-plan
 * listings, streams the staged image through the server-side watermark
 * (lib/watermark.ts) so the clean result never leaves the bucket.
 *
 * Data model (see lib/storage.ts): `images` rows are keyed `{imageId}_{variant}`.
 * The `full` row is the staged result and usually carries `original_path`;
 * legacy client uploads instead have a separate `{imageId}_original` row.
 */
import { Hono, type Context } from "hono";
import { getSupabaseAdmin } from "../lib/supabase-admin";
import { isUuid } from "../lib/storage";
import { fingerprint } from "../lib/redact";
import { watermarkJpeg, watermarkBusy, watermarkCacheGet, MAX_INPUT_BYTES } from "../lib/watermark";
import { SlidingWindowLimiter, resolveClientIp } from "../lib/ratelimit";
import { env } from "../env";
import { renderDemoPage } from "./demo-page";
import { APP_STORE_URL, logDemoView, logListingView } from "./demo-events";
import { policyForPlan, TRUST_IP_HEADER } from "./stage";

const IMAGE_ID_RE = /^[A-Za-z0-9-]{1,100}$/;
/** Owner plan per listing, so a page with 6 rooms does not cost 12 extra profile reads. */
const PLAN_CACHE_TTL_MS = 60_000;
const PLAN_CACHE_MAX = 500;

export interface Room {
  imageId: string;
  roomType: string;
  style: string;
  hasBefore: boolean;
}

/** What the page shows about the agent. Every field is already trimmed and capped; `null` = placeholder. */
export interface AgentCard {
  name: string | null;
  brokerage: string | null;
  license: string | null;
  phone: string | null;
}

export interface ListingPageData {
  base: string;
  listingId: string;
  title: string;
  rooms: Room[];
  agent: AgentCard;
  /** Free-plan listing: images come back watermarked and the page says so. */
  watermarked: boolean;
}

interface ImageRow {
  id: string;
  variant: "thumb" | "full" | "original";
  storage_path: string;
  original_path: string | null;
  room_type: string;
  style: string;
  created_at: string;
}

interface ProfileRow {
  plan: string | null;
  subscription_product_id?: string | null;
  subscription_expires_at?: string | null;
  agent_name?: string | null;
  license_number?: string | null;
  phone?: string | null;
  brokerage?: string | null;
}

export const PLACEHOLDERS = {
  name: "Listing agent",
  license: "License # not added yet",
  brokerage: "Brokerage not added yet",
  phone: "Phone not added yet",
} as const;

const FIELD_MAX = { name: 80, brokerage: 80, license: 40, phone: 40 } as const;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function imageIdOf(rowId: string): string {
  return rowId.replace(/_(full|original|thumb)$/, "");
}

function label(s: string): string {
  return s.replace(/[_-]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Trim, drop control characters, cap. Empty → null (placeholder). */
export function cleanField(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return t.length ? t : null;
}

export function agentFromProfile(p: ProfileRow | null | undefined): AgentCard {
  return {
    name: cleanField(p?.agent_name, FIELD_MAX.name),
    brokerage: cleanField(p?.brokerage, FIELD_MAX.brokerage),
    license: cleanField(p?.license_number, FIELD_MAX.license),
    phone: cleanField(p?.phone, FIELD_MAX.phone),
  };
}

/** tel: href from a display phone; null when it does not look like a dialable number. */
export function telHref(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^\d+]/g, "");
  const n = digits.startsWith("+") ? digits : digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith("1") ? `+${digits}` : null;
  return n && /^\+\d{8,15}$/.test(n) ? `tel:${n}` : null;
}

function initials(name: string | null): string {
  if (!name) return "SW";
  const parts = name.split(" ").filter((p) => /^[A-Za-z]/.test(p));
  const s = parts.slice(0, 2).map((p) => p[0]!.toUpperCase()).join("");
  return s || "SW";
}

// ─── Data access ─────────────────────────────────────────────────────────────

type Admin = NonNullable<ReturnType<typeof getSupabaseAdmin>>;

async function loadRows(admin: Admin, listingId: string): Promise<ImageRow[] | null> {
  const { data, error } = await admin
    .from("images")
    .select("id,variant,storage_path,original_path,room_type,style,created_at")
    .eq("listing_id", listingId)
    .eq("pending_delete", false)
    .is("deleted_at", null)
    .in("variant", ["full", "original"])
    .order("created_at", { ascending: true });
  if (error) {
    console.error(`[ListingPage] images read failed ${fingerprint(listingId)}: ${error.message}`);
    return null;
  }
  return (data ?? []) as ImageRow[];
}

export function roomsFrom(rows: ImageRow[]): Room[] {
  const originals = new Set(rows.filter((r) => r.variant === "original").map((r) => imageIdOf(r.id)));
  return rows
    .filter((r) => r.variant === "full")
    .map((r) => {
      const imageId = imageIdOf(r.id);
      return {
        imageId,
        roomType: r.room_type,
        style: r.style,
        hasBefore: Boolean(r.original_path) || originals.has(imageId),
      };
    });
}

const PLAN_COLS = "plan,subscription_product_id,subscription_expires_at";
const AGENT_SELECT = `${PLAN_COLS},agent_name,license_number,phone,brokerage`;
let warnedMissingColumns = false;

/**
 * Owner profile → agent card + plan. The agent columns ship in a separate
 * migration (app/supabase/migrations/20261119_profile_agent_fields.sql); until it
 * is applied PostgREST answers 42703, so fall back to `plan` only. Any other
 * failure yields `plan: null`, which callers treat as free (fail closed).
 */
async function loadOwner(admin: Admin, userId: string): Promise<{ agent: AgentCard; plan: string | null }> {
  let { data, error } = await admin.from("profiles").select(AGENT_SELECT).eq("user_id", userId).maybeSingle();
  if (error && (error.code === "42703" || /does not exist|could not find/i.test(error.message))) {
    if (!warnedMissingColumns) {
      warnedMissingColumns = true;
      console.warn("[ListingPage] profiles has no agent columns yet; showing placeholders (apply 20261119_profile_agent_fields.sql)");
    }
    ({ data, error } = await admin.from("profiles").select(PLAN_COLS).eq("user_id", userId).maybeSingle());
  }
  if (error) {
    console.error(`[ListingPage] profile read failed: ${error.message}`);
    return { agent: agentFromProfile(null), plan: null };
  }
  const row = (data ?? null) as ProfileRow | null;
  return { agent: agentFromProfile(row), plan: effectivePlan(row) };
}

/**
 * `profiles.plan` is client-writable (20261015b leaves it unpinned because the
 * shipped app writes it), so a free user could PATCH plan='pro' and get clean
 * images. The subscription_* columns ARE pinned by that migration's guard
 * trigger and are written only by the RevenueCat webhook, so a paid plan counts
 * only with that proof: a product id and an expiry that has not passed.
 * Anything else is free (watermarked). (Checker M1.)
 */
export function effectivePlan(row: ProfileRow | null, now = Date.now()): string {
  const plan = (row?.plan ?? "free").toLowerCase();
  if (!policyForPlan(plan).paid) return "free";
  if (!row?.subscription_product_id) return "free";
  const exp = row.subscription_expires_at ? Date.parse(row.subscription_expires_at) : NaN;
  if (!Number.isFinite(exp) || exp <= now) return "free";
  return plan;
}

/** Unknown plan, missing profile or a read error all count as free → watermark. */
export function isWatermarkedPlan(plan: string | null): boolean {
  return policyForPlan((plan ?? "free").toLowerCase()).watermark;
}

const planCache = new Map<string, { watermarked: boolean; at: number }>();

/** Tests only: the cache is keyed by listing id and would otherwise leak plan state between cases. */
export function resetListingPlanCache(): void {
  planCache.clear();
}

async function listingWatermarked(admin: Admin, listingId: string, userId: string): Promise<boolean> {
  const hit = planCache.get(listingId);
  if (hit && Date.now() - hit.at < PLAN_CACHE_TTL_MS) return hit.watermarked;
  const { plan } = await loadOwner(admin, userId);
  const watermarked = isWatermarkedPlan(plan);
  if (planCache.size >= PLAN_CACHE_MAX) planCache.delete(planCache.keys().next().value!);
  planCache.set(listingId, { watermarked, at: Date.now() });
  return watermarked;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function shell(opts: { title: string; description: string; url: string; ogImage?: string; body: string }): string {
  const { title, description, url, ogImage, body } = opts;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Stagewell">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
${ogImage ? `<meta property="og:image" content="${esc(ogImage)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(ogImage)}">` : `<meta name="twitter:card" content="summary">`}
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="robots" content="noindex, nofollow">
<style>
  :root { color-scheme: light; --paper: #FAF9F7; --raised: #FFFFFF; --line: #E8E4DE; --ink: #111827; --ink2: #6B665F; --ink3: #8E897F; --navy: #0F2A44; --navy-deep: #0A1D30; --info: #3D5A80; --info-tint: #E8EEF5; --serif: "Libre Baskerville", Georgia, "Times New Roman", serif; --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink); font-family: var(--sans); line-height: 1.5; -webkit-font-smoothing: antialiased; }
  main { max-width: 1040px; margin: 0 auto; padding: 0 16px 48px; }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 18px 0; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .wordmark { font-family: var(--serif); font-size: 22px; color: var(--navy); text-decoration: none; }
  .agent { display: flex; align-items: center; gap: 12px; font-size: 14px; }
  .agent .avatar { width: 42px; height: 42px; border-radius: 50%; background: var(--navy); color: #fff; display: grid; place-items: center; font-weight: 700; font-size: 14px; letter-spacing: .02em; flex: 0 0 auto; }
  .agent b { font-weight: 600; }
  .agent small { display: block; color: var(--ink2); font-size: 12.5px; }
  .agent a { color: var(--navy); text-decoration: none; }
  .agent .ph { color: var(--ink3); }
  .hero { padding: 26px 0 18px; }
  h1 { font-family: var(--serif); font-weight: 400; font-size: clamp(28px, 4.2vw, 40px); line-height: 1.08; letter-spacing: -.012em; margin: 0 0 6px; }
  .sub { color: var(--ink2); margin: 0 0 16px; font-size: 15px; }
  .disc { display: flex; gap: 10px; align-items: flex-start; background: var(--info-tint); border: 1px solid #d7e1ee; border-radius: 12px; padding: 12px 14px; font-size: 13.5px; line-height: 1.45; color: var(--ink); }
  .disc .i { width: 22px; height: 22px; border-radius: 50%; background: var(--info); color: #fff; display: grid; place-items: center; font-size: 12px; font-weight: 700; flex: 0 0 auto; font-family: var(--serif); }
  .disc a { color: var(--navy); font-weight: 600; }
  .rooms { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; margin-top: 18px; align-items: start; }
  figure { margin: 0; background: var(--raised); border: 1px solid var(--line); border-radius: 16px; overflow: hidden; }
  figcaption { padding: 10px 14px; font-size: 13.5px; color: var(--ink); display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  figcaption span { color: var(--ink2); font-size: 12.5px; }
  figcaption .orig { color: var(--navy); font-weight: 600; font-size: 12.5px; text-decoration: none; white-space: nowrap; }
  figcaption .orig.na { color: var(--ink3); font-weight: 500; }
  .ba { position: relative; aspect-ratio: 16 / 11; background: #0A1D30; overflow: hidden; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .ba img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  .ba .before { clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0); }
  .ba .handle { position: absolute; top: 0; bottom: 0; left: var(--pos, 50%); width: 2px; margin-left: -1px; background: #fff; box-shadow: 0 0 12px rgba(0,0,0,.5); pointer-events: none; }
  .ba .handle::after { content: "‹ ›"; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 38px; height: 38px; border-radius: 50%; background: var(--navy); color: #fff; font-size: 15px; font-weight: 700; display: grid; place-items: center; letter-spacing: 2px; box-shadow: 0 2px 10px rgba(0,0,0,.35); }
  .ba .tag { position: absolute; top: 10px; padding: 3px 10px; border-radius: 999px; background: rgba(17,24,39,.72); color: #fff; font-size: 11.5px; font-weight: 600; letter-spacing: .04em; pointer-events: none; }
  .ba .tag.l { left: 10px; } .ba .tag.r { right: 10px; background: var(--navy); }
  .ba input[type=range] { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: ew-resize; }
  .solo { display: block; width: 100%; aspect-ratio: 16 / 11; object-fit: contain; background: #0A1D30; }
  .empty { padding: 48px 16px; text-align: center; color: var(--ink2); border: 1px dashed var(--line); border-radius: 16px; margin-top: 18px; }
  .foot { border-top: 1px solid var(--line); margin-top: 28px; padding-top: 16px; font-size: 12.5px; color: var(--ink2); display: flex; justify-content: space-between; gap: 18px; flex-wrap: wrap; }
  .foot a { color: var(--navy); text-decoration: none; font-weight: 600; }
  .note { font-size: 12px; color: var(--ink3); margin-top: 10px; }
  @media (max-width: 640px) { .top { padding: 14px 0; } .agent { width: 100%; } }
</style>
</head>
<body>
<main>
${body}
</main>
<script>
  document.querySelectorAll(".ba input[type=range]").forEach(function (r) {
    var box = r.parentElement;
    function set() { box.style.setProperty("--pos", r.value + "%"); }
    r.addEventListener("input", set);
    set();
  });
</script>
</body>
</html>`;
}

function agentBlock(a: AgentCard): string {
  const tel = telHref(a.phone);
  const name = a.name ? esc(a.name) : `<span class="ph">${PLACEHOLDERS.name}</span>`;
  const brokerage = a.brokerage ? ` · ${esc(a.brokerage)}` : "";
  const license = a.license ? `License #${esc(a.license)}` : `<span class="ph">${PLACEHOLDERS.license}</span>`;
  const phone = a.phone
    ? tel
      ? `<a href="${esc(tel)}">${esc(a.phone)}</a>`
      : esc(a.phone)
    : `<span class="ph">${PLACEHOLDERS.phone}</span>`;
  return `<div class="agent" itemscope itemtype="https://schema.org/RealEstateAgent">
    <div class="avatar" aria-hidden="true">${esc(initials(a.name))}</div>
    <div><b itemprop="name">${name}</b>${brokerage}<small>${license} · ${phone}</small></div>
  </div>`;
}

export function renderListingPage(d: ListingPageData): string {
  const { base, listingId, title, rooms, agent } = d;
  const pageUrl = `${base}/l/${listingId}`;
  const img = (r: Room, kind: "before" | "after") => `/l/${listingId}/img/${encodeURIComponent(r.imageId)}/${kind}`;
  const count = rooms.length;
  const agentName = agent.name ?? "the listing agent";

  const figures = rooms
    .map((r, i) => {
      const room = esc(label(r.roomType));
      const alt = `${label(r.roomType)} staged in ${label(r.style)} style`;
      const origLink = r.hasBefore
        ? `<a class="orig" href="${img(r, "before")}" target="_blank" rel="noopener">Original ↗</a>`
        : `<span class="orig na">Original not on file</span>`;
      const caption = `<figcaption><div>${room} <span>· ${esc(label(r.style))}</span></div>${origLink}</figcaption>`;
      if (!r.hasBefore) {
        return `<figure><img class="solo" src="${img(r, "after")}" alt="${esc(alt)}" loading="${i ? "lazy" : "eager"}">${caption}</figure>`;
      }
      return `<figure>
  <div class="ba">
    <img src="${img(r, "after")}" alt="${esc(alt)}" loading="${i ? "lazy" : "eager"}">
    <img class="before" src="${img(r, "before")}" alt="${esc(label(r.roomType))}, unaltered original" loading="${i ? "lazy" : "eager"}">
    <span class="tag l">ORIGINAL</span><span class="tag r">VIRTUALLY STAGED</span>
    <div class="handle"></div>
    <input type="range" min="0" max="100" value="50" aria-label="Drag to compare the original and the virtually staged photo">
  </div>
  ${caption}
</figure>`;
    })
    .join("\n");

  const body = `<header class="top">
  <a class="wordmark" href="https://stagewell.app" rel="noopener">Stagewell</a>
  ${agentBlock(agent)}
</header>
<section class="hero">
  <h1>${esc(title)}</h1>
  <p class="sub">${count === 0 ? "No staged rooms yet" : `${count} room${count === 1 ? "" : "s"} virtually staged`} · Listed by ${esc(agentName)}${agent.brokerage ? `, ${esc(agent.brokerage)}` : ""}</p>
  <div class="disc" role="note"><div class="i" aria-hidden="true">i</div><div><b>These photos are virtually staged.</b> Furniture and decor were added digitally and are not included in the sale. Walls, windows, floors and room dimensions are unchanged. The unaltered original is provided next to every staged photo${count ? ` (<a href="#rooms">see the originals</a>)` : ""}.</div></div>
</section>
${count === 0 ? `<div class="empty">Staged photos for this listing will appear here.</div>` : `<div class="rooms" id="rooms">${figures}</div>`}
<footer class="foot">
  <div>Staged with Stagewell by the listing agent · Virtually staged</div>
  <div>Are you an agent? <a href="${esc(APP_STORE_URL)}" rel="noopener">Stage your listing from your phone →</a></div>
</footer>`;

  return shell({
    title: `${title} · Virtually staged`,
    description: count ? `See ${count} virtually staged room${count === 1 ? "" : "s"} for ${title}, with the unaltered originals.` : `Virtually staged photos for ${title}.`,
    url: pageUrl,
    ogImage: rooms[0] ? `${base}${img(rooms[0], "after")}` : undefined,
    body,
  });
}

function notFound(): string {
  return shell({
    title: "Listing not found · Stagewell",
    description: "This listing does not exist or is no longer shared.",
    url: env.BACKEND_URL,
    body: `<header class="top"><a class="wordmark" href="https://stagewell.app">Stagewell</a></header><section class="hero"><h1>Listing not found</h1><p class="sub">This link may have expired or the listing was removed.</p></section>`,
  });
}

// ─── Routes ──────────────────────────────────────────────────────────────────

const listingPageRouter = new Hono();

listingPageRouter.use("*", async (c, next) => {
  await next();
  c.header("X-Robots-Tag", "noindex, nofollow");
});

listingPageRouter.get("/demo", (c) => {
  const base = new URL(c.req.url).origin.replace(/^http:\/\/(?!localhost)/, "https://");
  logDemoView(c, "/l/demo");
  c.header("Cache-Control", "public, max-age=300");
  return c.html(renderDemoPage(base, c.req.query("ct")));
});

// Public, unauthenticated: per-IP budget (page views are cheap, images may cost a watermark render).
const pageLimiter = new SlidingWindowLimiter(Number(process.env.LISTING_PAGE_PER_IP_PER_MINUTE) || 120, 60_000);
const imageLimiter = new SlidingWindowLimiter(Number(process.env.LISTING_IMAGE_PER_IP_PER_MINUTE) || 240, 60_000);

listingPageRouter.use("*", async (c, next) => {
  const isImage = /\/img\//.test(c.req.path);
  const client = resolveClientIp((n) => c.req.header(n), TRUST_IP_HEADER);
  if (client.trusted && !(isImage ? imageLimiter : pageLimiter).take(client.ip)) {
    c.header("Retry-After", "60");
    return c.text("Too many requests", 429);
  }
  await next();
});

listingPageRouter.get("/:listingId", async (c) => {
  const listingId = c.req.param("listingId").toLowerCase();
  const base = new URL(c.req.url).origin.replace(/^http:\/\/(?!localhost)/, "https://");
  if (!isUuid(listingId)) return c.html(renderDemoPage(base), 200);

  const admin = getSupabaseAdmin();
  if (!admin) return c.html(notFound(), 503);

  const { data: listing, error } = await admin
    .from("listings")
    .select("id,title,is_archived,user_id")
    .eq("id", listingId)
    .maybeSingle();
  if (error) {
    console.error(`[ListingPage] listing read failed ${fingerprint(listingId)}: ${error.message}`);
    return c.html(notFound(), 503);
  }
  if (!listing) return c.html(renderDemoPage(base), 200);

  const [rows, owner] = await Promise.all([loadRows(admin, listingId), loadOwner(admin, listing.user_id as string)]);
  if (rows === null) return c.html(notFound(), 503);
  const rooms = roomsFrom(rows);
  const watermarked = isWatermarkedPlan(owner.plan);
  planCache.set(listingId, { watermarked, at: Date.now() });

  logListingView(c, { listing: fingerprint(listingId), plan: watermarked ? "free" : "paid", rooms: rooms.length });
  c.header("Cache-Control", "public, max-age=300");
  return c.html(
    renderListingPage({
      base,
      listingId,
      title: (listing.title as string)?.trim() || "Staged listing",
      rooms,
      agent: owner.agent,
      watermarked,
    }),
  );
});

listingPageRouter.get("/:listingId/img/:imageId/:kind", async (c) => {
  const listingId = c.req.param("listingId").toLowerCase();
  const imageId = c.req.param("imageId");
  const kind = c.req.param("kind");
  if (!isUuid(listingId) || !IMAGE_ID_RE.test(imageId) || (kind !== "before" && kind !== "after")) {
    return c.text("Not found", 404);
  }
  const admin = getSupabaseAdmin();
  if (!admin) return c.text("Unavailable", 503);

  const { data, error } = await admin
    .from("images")
    .select("id,variant,storage_path,original_path")
    .in("id", [`${imageId}_full`, `${imageId}_original`])
    .eq("listing_id", listingId)
    .eq("pending_delete", false)
    .is("deleted_at", null);
  if (error) {
    console.error(`[ListingPage] image read failed ${imageId}: ${error.message}`);
    return c.text("Unavailable", 503);
  }
  const rows = (data ?? []) as Pick<ImageRow, "id" | "variant" | "storage_path" | "original_path">[];
  const full = rows.find((r) => r.variant === "full");
  const original = rows.find((r) => r.variant === "original");
  const path = kind === "after" ? full?.storage_path : full?.original_path ?? original?.storage_path;
  if (!path) return c.text("Not found", 404);

  let watermarked = false;
  if (kind === "after") {
    const { data: listing, error: lErr } = await admin.from("listings").select("id,user_id").eq("id", listingId).maybeSingle();
    if (lErr || !listing) return c.text(lErr ? "Unavailable" : "Not found", lErr ? 503 : 404);
    watermarked = await listingWatermarked(admin, listingId, listing.user_id as string);
  }

  // Free-plan staged result: serve watermarked bytes from the cache when possible.
  if (watermarked) {
    const hit = watermarkCacheGet(path);
    if (hit) return imageResponse(c, hit);
  }

  // Every image is streamed through the server rather than redirected to a signed
  // URL: the URL's path starts with the owner's user id, which is the secret that
  // makes a listing id derivable (Checker M2).
  const { data: file, error: dErr } = await admin.storage.from(env.STAGE_OUTPUT_BUCKET).download(path);
  if (dErr || !file) {
    console.error(`[ListingPage] download failed ${fingerprint(path)}: ${dErr?.message}`);
    return c.text("Not found", 404);
  }
  if (file.size > MAX_INPUT_BYTES) {
    console.error(`[ListingPage] object too large ${fingerprint(path)}: ${file.size}`);
    return c.text("Unavailable", watermarked ? 503 : 404);
  }
  const raw = new Uint8Array(await file.arrayBuffer());
  if (!watermarked) return imageResponse(c, raw, file.type);

  if (watermarkBusy()) {
    c.header("Retry-After", "5");
    return c.text("Busy, retry shortly", 503);
  }
  const marked = await watermarkJpeg(raw, path);
  if (!marked) {
    c.header("Retry-After", "5");
    return c.text("Unavailable", 503); // fail closed; /health.watermark says why
  }
  return imageResponse(c, marked);
});

function imageResponse(c: Context, bytes: Uint8Array, type?: string): Response {
  c.header("Cache-Control", "public, max-age=1800");
  c.header("Content-Type", type && /^image\/(jpeg|png|webp)$/.test(type) ? type : "image/jpeg");
  c.header("X-Content-Type-Options", "nosniff");
  return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

export { listingPageRouter };
