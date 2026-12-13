/**
 * Plan policy shared by /api/stage and the public listing page, so the paid
 * check cannot drift between them.
 *
 * `profiles.plan` is client-writable (20261015b leaves it unpinned because the
 * shipped app writes it), so a free user could PATCH plan='pro' and get clean
 * images. The subscription_* columns ARE pinned by that migration's guard
 * trigger and are written only by the RevenueCat webhook, so a paid plan counts
 * only with that proof: a product id and an expiry that has not passed.
 * Anything else is free (watermarked). (Checker M1, share page.)
 */
import { env } from "../env";
import { isImageSize, type ImageSize } from "./gemini";

export const PAID_PLANS = new Set(["professional", "scale", "unlimited", "starter", "pro", "brokerage"]);

export function policyForPlan(plan: string): { watermark: boolean; size: ImageSize; paid: boolean } {
  const paid = PAID_PLANS.has(plan);
  // GEMINI_PAID_IMAGE_SIZE is schema-restricted to 1K|2K; the runtime check keeps 4K out even if the schema changes.
  const paidSize: ImageSize = isImageSize(env.GEMINI_PAID_IMAGE_SIZE) ? env.GEMINI_PAID_IMAGE_SIZE : "1K";
  return {
    paid,
    watermark: !paid,
    size: paid ? paidSize : "1K",
  };
}

export interface PlanRow {
  plan: string | null;
  subscription_product_id?: string | null;
  subscription_expires_at?: string | null;
}

export function effectivePlan(row: PlanRow | null, now = Date.now()): string {
  const plan = (row?.plan ?? "free").toLowerCase();
  if (!policyForPlan(plan).paid) return "free";
  if (!row?.subscription_product_id) return "free";
  const exp = row.subscription_expires_at ? Date.parse(row.subscription_expires_at) : NaN;
  if (!Number.isFinite(exp) || exp <= now) return "free";
  return plan;
}
