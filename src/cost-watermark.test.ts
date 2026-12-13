/**
 * 1.0.19 item 8 (backend): cost_cents on every generation row, server-side
 * watermark at stage time for free users (server-owned paid check), honest /health.
 */
import { describe, expect, test, afterEach } from "bun:test";
import sharp from "sharp";
import app, { stagingState } from "./index";
import { geminiGuard } from "./lib/gemini";
import { effectivePlan, policyForPlan } from "./lib/plan";
import { effectivePlan as effectivePlanViaListing } from "./routes/listing-page";
import { policyForPlan as policyViaStage } from "./routes/stage";
import {
  generationCostCents,
  successRow,
  refundedRow,
  PROFILE_POLICY_COLS,
  watermarkForResponse,
} from "./routes/stage";

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

describe("cost_cents", () => {
  test("whole cents from the documented per-image defaults (1K 6.7c → 7, 2K 10.1c → 10)", () => {
    expect(generationCostCents("1K")).toBe(7);
    expect(generationCostCents("2K")).toBe(10);
  });
  test("an unknown size falls back to the 1K price, never NaN", () => {
    expect(generationCostCents("4K" as never)).toBe(7);
  });
  test("succeeded row carries cost_cents for the size actually generated", () => {
    const r = successRow({ latencyMs: 12, size: "2K", options: { a: 1 }, attempts: 2, storageError: null });
    expect(r.status).toBe("succeeded");
    expect(r.cost_cents).toBe(10);
    expect(r.output_size).toBe("2K");
    expect(r.options).toEqual({ a: 1, attempts: 2 });
    expect(r.error).toBeNull();
  });
  test("refunded row costs 0 (credit returned, no image billed)", () => {
    const r = refundedRow({ code: "blocked", latencyMs: 5, options: {}, attempts: 1 });
    expect(r.status).toBe("refunded");
    expect(r.cost_cents).toBe(0);
  });
});

describe("paid check is server-owned (never profiles.plan alone)", () => {
  test("select list includes the pinned subscription columns", () => {
    expect(PROFILE_POLICY_COLS).toContain("plan");
    expect(PROFILE_POLICY_COLS).toContain("subscription_product_id");
    expect(PROFILE_POLICY_COLS).toContain("subscription_expires_at");
  });
  test("plan=pro with no subscription proof is free", () => {
    expect(effectivePlan({ plan: "pro" })).toBe("free");
    expect(effectivePlan({ plan: "pro", subscription_product_id: "p", subscription_expires_at: null })).toBe("free");
    expect(effectivePlan({ plan: "pro", subscription_product_id: "p", subscription_expires_at: PAST })).toBe("free");
  });
  test("plan=pro with product + future expiry is paid", () => {
    expect(effectivePlan({ plan: "pro", subscription_product_id: "p", subscription_expires_at: FUTURE })).toBe("pro");
  });
  test("share page and stage share one implementation", () => {
    expect(effectivePlanViaListing).toBe(effectivePlan);
    expect(policyViaStage).toBe(policyForPlan);
  });
});

describe("watermarkForResponse (stage time, same helper as the share page)", () => {
  let jpeg: Buffer;
  const make = async () => (jpeg ??= await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg().toBuffer());

  test("free: returns watermarked jpeg bytes, different from the clean input", async () => {
    const clean = await make();
    const out = await watermarkForResponse(clean, "image/png", true);
    expect(out.applied).toBe(true);
    expect(out.mimeType).toBe("image/jpeg");
    expect(Buffer.from(out.base64, "base64").equals(clean)).toBe(false);
    const meta = await sharp(Buffer.from(out.base64, "base64")).metadata();
    expect([meta.width, meta.height]).toEqual([640, 480]);
  });
  test("paid: untouched", async () => {
    const clean = await make();
    const out = await watermarkForResponse(clean, "image/jpeg", false);
    expect(out.applied).toBe(false);
    expect(out.base64).toBe(clean.toString("base64"));
    expect(out.mimeType).toBe("image/jpeg");
  });
  test("helper unavailable → existing behaviour (clean bytes, applied=false so the client still marks)", async () => {
    const clean = await make();
    const out = await watermarkForResponse(clean, "image/png", true, async () => null);
    expect(out.applied).toBe(false);
    expect(out.base64).toBe(clean.toString("base64"));
    expect(out.mimeType).toBe("image/png");
  });
  test("helper throwing is also fail-closed to existing behaviour", async () => {
    const clean = await make();
    const out = await watermarkForResponse(clean, "image/png", true, async () => {
      throw new Error("boom");
    });
    expect(out.applied).toBe(false);
    expect(out.base64).toBe(clean.toString("base64"));
  });
});

describe("/health staging truthfulness", () => {
  afterEach(() => geminiGuard.reset());
  test("a manual trip still reads paused and leaks no reason/counters", async () => {
    geminiGuard.trip();
    const body = (await (await app.fetch(new Request("http://localhost/health"))).json()) as Record<string, unknown>;
    expect(body.staging).toBe("paused");
    expect(JSON.stringify(body)).not.toMatch(/manual|daily_|breaker|requests|attempts|cost/);
  });
  test("stagingState: needs key AND Supabase admin, and a trip always wins", () => {
    expect(stagingState(null, true, true)).toBe("available");
    expect(stagingState(null, true, false)).toBe("not_configured"); // was misreported "available"
    expect(stagingState(null, false, true)).toBe("not_configured");
    expect(stagingState("daily_cost", true, true)).toBe("paused");
    expect(stagingState("manual", false, false)).toBe("paused");
  });
});
