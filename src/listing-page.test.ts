/**
 * Public listing page (GET /l/:id) — 1.0.19 item 4.
 *
 * Supabase is replaced with an in-memory fake so these run without credentials.
 * Covers: agent block from the profile (placeholders when empty / column missing),
 * the "Virtually staged" statement, originals next to every staged photo, no lead
 * form / no outbound email, noindex, one structured view log line per GET with no
 * raw listing id or user agent, and watermarked staged images for free-plan listings
 * (images are streamed through the server, never redirected to a signed URL).
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import sharp from "sharp";

const LISTING = "0b1f4a2e-7c3d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER = "1b1f4a2e-7c3d-4e5f-8a9b-0c1d2e3f4a5c";
const USER = "u-paid";
const FREE_USER = "u-free";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

type Filter = { op: string; col: string; val: unknown };
type Handler = (sel: string, filters: Filter[]) => { data: unknown; error: null | { code?: string; message: string } };

// ── Minimal PostgREST-shaped fake ─────────────────────────────────────────
const tables: Record<string, Handler> = {};
let signedCalls: string[] = [];
let downloadCalls: string[] = [];
let jpegBytes: Uint8Array;

function builder(table: string, sel: string) {
  const filters: Filter[] = [];
  const run = () => {
    const h = tables[table];
    if (!h) return { data: null, error: { message: `no handler for ${table}` } };
    return h(sel, filters);
  };
  const b: Record<string, unknown> = {
    eq: (col: string, val: unknown) => { filters.push({ op: "eq", col, val }); return b; },
    is: (col: string, val: unknown) => { filters.push({ op: "is", col, val }); return b; },
    in: (col: string, val: unknown) => { filters.push({ op: "in", col, val }); return b; },
    order: () => b,
    maybeSingle: async () => {
      const r = run();
      const rows = Array.isArray(r.data) ? r.data : r.data ? [r.data] : [];
      return { data: rows[0] ?? null, error: r.error };
    },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return b;
}

const fakeAdmin = {
  from: (table: string) => ({ select: (sel: string) => builder(table, sel) }),
  storage: {
    from: () => ({
      createSignedUrl: async (path: string) => { signedCalls.push(path); return { data: { signedUrl: `https://signed.example/${path}` }, error: null }; },
      download: async (path: string) => { downloadCalls.push(path); return { data: new Blob([jpegBytes]), error: null }; },
    }),
  },
};

const realAdminModule = await import("./lib/supabase-admin");
mock.module("./lib/supabase-admin", () => ({ ...realAdminModule, getSupabaseAdmin: () => fakeAdmin }));

const { default: server } = await import("./index");
const { watermarkJpeg, resetWatermarkState } = await import("./lib/watermark");
const { resetListingPlanCache } = await import("./routes/listing-page");

/** Body assertions without dumping the whole HTML into the failure output. */
const has = (body: string, s: string) => expect(body.includes(s), `expected page to contain: ${s}`).toBe(true);
const lacks = (body: string, s: string) => expect(body.includes(s), `expected page NOT to contain: ${s}`).toBe(false);

function req(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return server.fetch(new Request(`http://localhost${path}`, { method: init.method ?? "GET", headers: { "user-agent": IPHONE, ...init.headers } }));
}

const imageRows = (ids: string[], withOriginal = true) =>
  ids.flatMap((id, i) => [
    { id: `${id}_full`, variant: "full", storage_path: `u/${id}/full.jpg`, original_path: withOriginal ? `u/${id}/original.jpg` : null, room_type: i ? "kitchen" : "living-room", style: "modern", created_at: `2026-11-0${i + 1}T00:00:00Z` },
  ]);

function setListing(opts: { userId?: string; title?: string; plan?: string; profile?: Record<string, unknown> | null; profileError?: { code: string; message: string }; images?: unknown[] } = {}) {
  const userId = opts.userId ?? USER;
  tables.listings = (_sel, f) => {
    const id = f.find((x) => x.col === "id")?.val;
    if (id !== LISTING) return { data: null, error: null };
    return { data: { id: LISTING, title: opts.title ?? "1428 Alder Ct", is_archived: false, user_id: userId }, error: null };
  };
  tables.profiles = (sel) => {
    if (opts.profileError && sel.includes("agent_name")) return { data: null, error: opts.profileError };
    if (opts.profile === null) return { data: null, error: null };
    const plan = opts.plan ?? "professional";
    const proof = plan === "free" || plan === "vip" ? {} : { subscription_product_id: `${plan}_monthly`, subscription_expires_at: new Date(Date.now() + 864e5).toISOString() };
    if (!sel.includes("agent_name")) return { data: { plan, ...proof }, error: null }; // pre-migration shape
    return { data: { plan, ...proof, agent_name: "Dillon L.", license_number: "02445378", phone: "(619) 555-0142", brokerage: "Keller Williams", ...(opts.profile ?? {}) }, error: null };
  };
  tables.images = (_sel, f) => {
    const lid = f.find((x) => x.col === "listing_id")?.val;
    if (lid !== LISTING) return { data: [], error: null };
    const rows = (opts.images ?? imageRows(["img1", "img2"])) as { id: string }[];
    const inIds = f.find((x) => x.op === "in" && x.col === "id")?.val as string[] | undefined;
    return { data: inIds ? rows.filter((r) => inIds.includes(r.id)) : rows, error: null };
  };
}

let lines: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(async () => {
  lines = [];
  signedCalls = [];
  downloadCalls = [];
  for (const k of Object.keys(tables)) delete tables[k];
  resetListingPlanCache();
  resetWatermarkState();
  spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
  jpegBytes = new Uint8Array(await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 200, g: 180, b: 160 } } }).jpeg().toBuffer());
});
afterEach(() => spy.mockRestore());

const events = () => lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((e) => e.message === "listing_event");

describe("GET /l/:id page", () => {
  test("agent block from the profile, statement, originals, noindex, no lead form", async () => {
    setListing();
    const res = await req(`/l/${LISTING}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    const body = await res.text();
    has(body, '<meta name="robots" content="noindex');
    for (const s of ["Dillon L.", "Keller Williams", "02445378", "(619) 555-0142", 'href="tel:+16195550142"']) has(body, s);
    has(body, "virtually staged");
    has(body, "Virtually staged");
    // Originals: one link per room, pointing at the before image of that room.
    has(body, `href="/l/${LISTING}/img/img1/before"`);
    has(body, `href="/l/${LISTING}/img/img2/before"`);
    expect((body.match(/class="orig"/g) ?? []).length).toBe(2);
    // 1.0.20 scope stays out: no form, no email, no third-party script.
    for (const bad of ["<form", "mailto:", "<script src", "document.cookie", "localStorage"]) lacks(body, bad);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("placeholders when the profile has no agent fields, and when the columns do not exist yet", async () => {
    setListing({ profile: { agent_name: null, license_number: null, phone: null, brokerage: null } });
    let body = await (await req(`/l/${LISTING}`)).text();
    has(body, "Listing agent");
    has(body, "License # not added yet");
    lacks(body, "tel:");

    setListing({ profileError: { code: "42703", message: 'column profiles.agent_name does not exist' } });
    const res = await req(`/l/${LISTING}`);
    expect(res.status).toBe(200);
    body = await res.text();
    has(body, "Listing agent");
    has(body, "License # not added yet");
  });

  test("agent fields are escaped and capped", async () => {
    setListing({ profile: { agent_name: `<script>alert(1)</script>${"A".repeat(200)}`, brokerage: '"><img src=x onerror=1>' } });
    const body = await (await req(`/l/${LISTING}`)).text();
    lacks(body, "<script>alert");
    lacks(body, "<img src=x");
    has(body, "&lt;script&gt;");
    lacks(body, "A".repeat(100));
  });

  test("unknown or non-uuid id never 500s and logs nothing", async () => {
    setListing();
    expect((await req(`/l/${OTHER}`)).status).toBe(200); // demo page fallback, as before
    expect((await req(`/l/not-a-uuid`)).status).toBe(200);
    expect(events().length).toBe(0);
  });
});

describe("view logging", () => {
  test("one structured line per GET; fingerprint only, no UA, no raw id; HEAD not counted", async () => {
    setListing({ plan: "free" });
    await req(`/l/${LISTING}?utm=x`);
    const ev = events();
    expect(ev.length).toBe(1);
    expect(Object.keys(ev[0]).sort()).toEqual(["evt", "level", "listing", "message", "plan", "rooms", "ts", "ua"]);
    expect(ev[0]).toMatchObject({ message: "listing_event", level: "info", evt: "share_page_viewed", ua: "mobile", rooms: 2, plan: "free" });
    expect(ev[0].listing).toMatch(/^[0-9a-f]{8}$/);
    const line = lines.find((l) => l.includes("listing_event"))!;
    for (const leak of [LISTING, "iPhone", "utm", USER, FREE_USER, "Dillon"]) expect(line).not.toContain(leak);
    await req(`/l/${LISTING}`, { method: "HEAD" });
    expect(events().length).toBe(1);
  });
});

describe("images", () => {
  test("paid plan: staged + original are streamed clean (no redirect, no path-bearing URL)", async () => {
    setListing({ plan: "professional" });
    const after = await req(`/l/${LISTING}/img/img1/after`);
    expect(after.status).toBe(200);
    expect(after.headers.get("location")).toBeNull();
    expect(Buffer.from(await after.arrayBuffer()).equals(Buffer.from(jpegBytes))).toBe(true); // clean bytes
    const before = await req(`/l/${LISTING}/img/img1/before`);
    expect(before.status).toBe(200);
    expect(downloadCalls).toEqual(["u/img1/full.jpg", "u/img1/original.jpg"]);
    expect(signedCalls).toEqual([]);
  });

  test("free plan: staged image is served watermarked (same size, different bytes); the original is untouched", async () => {
    setListing({ userId: FREE_USER, plan: "free" });
    const after = await req(`/l/${LISTING}/img/img1/after`);
    expect(after.status).toBe(200);
    expect(after.headers.get("content-type")).toBe("image/jpeg");
    expect(after.headers.get("x-robots-tag")).toContain("noindex");
    const out = new Uint8Array(await after.arrayBuffer());
    expect(out.length).toBeGreaterThan(100);
    expect(Buffer.from(out).equals(Buffer.from(jpegBytes))).toBe(false);
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([640, 480]);
    expect(downloadCalls).toEqual(["u/img1/full.jpg"]);
    expect(signedCalls).toEqual([]);
    const before = await req(`/l/${LISTING}/img/img1/before`);
    expect(before.status).toBe(200); // originals are the agent's own unstaged photo: served clean
    expect(downloadCalls).toEqual(["u/img1/full.jpg", "u/img1/original.jpg"]);
  });

  test("unknown plan and missing profile are treated as free (fail closed)", async () => {
    setListing({ profile: null });
    expect((await req(`/l/${LISTING}/img/img1/after`)).status).toBe(200);
    expect(downloadCalls.length).toBe(1);
    setListing({ plan: "vip" });
    expect((await req(`/l/${LISTING}/img/img2/after`)).status).toBe(200);
    expect(downloadCalls.length).toBe(2);
  });

  test("image ids and kinds are validated; cross-listing ids 404", async () => {
    setListing();
    expect((await req(`/l/${LISTING}/img/../etc/after`)).status).toBe(404);
    expect((await req(`/l/${LISTING}/img/img1/raw`)).status).toBe(404);
    expect((await req(`/l/${OTHER}/img/img1/after`)).status).toBe(404);
    expect((await req(`/l/${LISTING}/img/nope/after`)).status).toBe(404);
  });
});

describe("watermarkJpeg", () => {
  test("changes the pixels, keeps the dimensions, and the overlay covers more than a corner", async () => {
    const out = await watermarkJpeg(jpegBytes);
    expect(out).not.toBeNull();
    const a = await sharp(jpegBytes).raw().toBuffer();
    const b = await sharp(out!).raw().toBuffer();
    expect(a.length).toBe(b.length);
    // Count pixels that moved by more than JPEG noise, split into a 3x3 grid: at least 6 cells touched.
    const w = 640, h = 480, cells = new Set<number>();
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 3;
      if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) > 40) cells.add(Math.floor(y / (h / 3)) * 3 + Math.floor(x / (w / 3)));
    }
    expect(cells.size).toBeGreaterThanOrEqual(6);
  });

  test("garbage input returns null instead of throwing", async () => {
    expect(await watermarkJpeg(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});
