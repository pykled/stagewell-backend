/**
 * Maker r2 repros for the share-page Checker findings (H1, M1, M2, rate limit).
 * Each test failed against c61b753 before the fix.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import sharp from "sharp";

const LISTING = "0b1f4a2e-7c3d-4e5f-8a9b-0c1d2e3f4a5b";
const USER = "11111111-aaaa-4bbb-8ccc-222222222222";
type Row = Record<string, unknown>;
let profile: Row = {};
let bytes: Uint8Array = new Uint8Array();
let downloads = 0;
let signed = 0;
let lastDownloadPath = "";

const rows = [{ id: "img1_full", variant: "full", storage_path: `${USER}/img1/full.jpg`, original_path: `${USER}/img1/orig.jpg` }];
function b(table: string) {
  const f: Record<string, unknown> = {};
  const run = () => {
    if (table === "listings") return { data: { id: LISTING, title: "T", is_archived: false, user_id: USER }, error: null };
    if (table === "profiles") return { data: profile, error: null };
    if (table === "images") return { data: rows, error: null };
    return { data: null, error: null };
  };
  const o: Record<string, unknown> = {
    eq: () => o, is: () => o, in: () => o, order: () => o,
    maybeSingle: async () => run(),
    then: (r: (v: unknown) => unknown) => Promise.resolve({ data: run().data ? (Array.isArray(run().data) ? run().data : [run().data]) : [], error: null }).then(r),
  };
  void f;
  return o;
}
const fakeAdmin = {
  from: (t: string) => ({ select: () => b(t) }),
  storage: { from: () => ({
    createSignedUrl: async (p: string) => { signed++; return { data: { signedUrl: `https://x.supabase.co/object/sign/${p}?token=t` }, error: null }; },
    download: async (p: string) => { downloads++; lastDownloadPath = p; return { data: new Blob([bytes], { type: "image/jpeg" }), error: null }; },
  }) },
};
const realAdmin = await import("./lib/supabase-admin");
mock.module("./lib/supabase-admin", () => ({ ...realAdmin, getSupabaseAdmin: () => fakeAdmin }));
const { default: server } = await import("./index");
const { resetListingPlanCache } = await import("./routes/listing-page");
const { watermarkJpeg, resetWatermarkState } = await import("./lib/watermark");

let ipCounter = 0;
const get = (path: string, ip = `10.9.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`) =>
  server.fetch(new Request(`http://localhost${path}`, { headers: { "x-forwarded-for": ip, "user-agent": "t" } }));

const future = () => new Date(Date.now() + 10 * 86400e3).toISOString();
let spy: ReturnType<typeof spyOn>;
beforeEach(async () => {
  resetListingPlanCache(); resetWatermarkState?.();
  downloads = 0; signed = 0;
  profile = { plan: "free", agent_name: "A", license_number: null, phone: null, brokerage: null, subscription_product_id: null, subscription_expires_at: null };
  bytes = new Uint8Array(await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 9, g: 9, b: 9 } } }).jpeg().toBuffer());
  spy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => spy.mockRestore());

describe("H1 watermark pixel bomb", () => {
  test("image over the pixel cap is refused (null) and fast", async () => {
    // 12000x12000 solid JPEG compresses to a few hundred KB but is 144 Mpx.
    const bomb = new Uint8Array(await sharp({ create: { width: 12000, height: 12000, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg({ quality: 20 }).toBuffer());
    const t = Date.now();
    expect(await watermarkJpeg(bomb)).toBeNull();
    expect(Date.now() - t).toBeLessThan(1500);
  });
  test("input over the byte cap is refused before decoding", async () => {
    const big = new Uint8Array(30 * 1024 * 1024);
    expect(await watermarkJpeg(big)).toBeNull();
  });
  test("route: oversized stored object -> 503, never clean bytes", async () => {
    bytes = new Uint8Array(30 * 1024 * 1024);
    const r = await get(`/l/${LISTING}/img/img1/after`);
    expect(r.status).toBe(503);
  });
  test("concurrency cap: surplus requests get 503 + Retry-After instead of queueing", async () => {
    const real = bytes;
    const many = await Promise.all(Array.from({ length: 12 }, () => get(`/l/${LISTING}/img/img1/after`)));
    const codes = many.map((r) => r.status);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThan(0);
    expect(codes.some((c) => c === 503)).toBe(true);
    expect(many.find((r) => r.status === 503)!.headers.get("retry-after")).toBeTruthy();
    void real;
  });
  test("watermarked bytes are cached per path (second view does not re-download or re-encode)", async () => {
    await get(`/l/${LISTING}/img/img1/after`);
    const n = downloads;
    const r = await get(`/l/${LISTING}/img/img1/after`);
    expect(r.status).toBe(200);
    expect(downloads).toBe(n);
  });
});

describe("M1 client-writable profiles.plan", () => {
  test("plan='pro' with no server-owned subscription proof is still watermarked", async () => {
    profile.plan = "pro";
    const r = await get(`/l/${LISTING}/img/img1/after`);
    expect(r.status).toBe(200); // served watermarked bytes, not a redirect to the clean file
    expect(r.headers.get("location")).toBeNull();
    expect(signed).toBe(0);
    expect(downloads).toBeGreaterThan(0);
    const logs: string[] = [];
    spy.mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    await get(`/l/${LISTING}`);
    expect(logs.some((l) => l.includes("listing_event") && l.includes('"plan":"free"'))).toBe(true);
  });
  test("expired subscription is watermarked; live one is clean", async () => {
    profile = { ...profile, plan: "professional", subscription_product_id: "professional_monthly_19", subscription_expires_at: new Date(Date.now() - 1000).toISOString() };
    await get(`/l/${LISTING}/img/img1/after`);
    expect(downloads).toBeGreaterThan(0);
    resetListingPlanCache();
    downloads = 0;
    profile.subscription_expires_at = future();
    const r = await get(`/l/${LISTING}/img/img1/after`);
    expect(r.status).toBe(200);
    expect(lastDownloadPath).toBe(`${USER}/img1/full.jpg`);
  });
});

describe("M2 userId leak through the signed URL", () => {
  test("no response carries a redirect or body with the owner's user id", async () => {
    profile = { ...profile, plan: "professional", subscription_product_id: "p", subscription_expires_at: future() };
    for (const kind of ["after", "before"]) {
      const r = await get(`/l/${LISTING}/img/img1/${kind}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("location")).toBeNull();
      for (const [, v] of r.headers) expect(v).not.toContain(USER);
    }
    expect(signed).toBe(0);
  });
});

describe("rate limit on /l/*", () => {
  test("one IP gets 429 after the per-minute budget; another IP is unaffected", async () => {
    let last = 200;
    for (let i = 0; i < 200; i++) { last = (await get(`/l/not-a-uuid`, "203.0.113.7")).status; if (last === 429) break; }
    expect(last).toBe(429);
    expect((await get(`/l/not-a-uuid`, "203.0.113.8")).status).toBe(200);
  });
});
