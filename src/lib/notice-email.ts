/**
 * Pre-renewal notice (Stagewell 1.0.20, docs/SUBSCRIPTION_OFFER_STRATEGY_2026-12-14.md §3.3 item 2).
 *
 * California B&P §17602 (AB 2863, in force 2025) requires a notice 3 to 21 days
 * before a promotional price ends and the subscription renews at the full price.
 * Apple sends none. The backend cron (routes/cron.ts, POST /api/cron/renewal-notices)
 * builds the text here and sends it through `NoticeSender`.
 *
 * Template is a constant so legal changes are one edit; the exact text ships in
 * docs/FIXLOG_1020-sub-pricing-backend and needs Dillon's one-time approval
 * (Tier A, outbound email) before CRON_SECRET + RESEND_API_KEY are set in Railway.
 *
 * Privacy: the recipient address never appears in logs or in the notices table.
 */
import { env } from "../env";

/** List prices as configured in App Store Connect (USD). Localised prices are Apple's business. */
export const PRO_MONTHLY_PRICE_USD = 19;
export const PRO_ANNUAL_PRICE_USD = 119.99;
export const PRO_CREDITS_PER_MONTH = 50;
export const ANNUAL_SAVING_USD = Math.round(PRO_MONTHLY_PRICE_USD * 12 - PRO_ANNUAL_PRICE_USD); // 109

export interface NoticeInput {
  /** The date the first full-price charge lands (intro period expiry). */
  renewsAt: Date;
  /** Banked (unused) credits the subscriber keeps. */
  bankedCredits: number;
  /** For "Friday" vs "on 20 January": days until renewal. */
  now?: Date;
}

export interface NoticeMessage {
  subject: string;
  text: string;
  html: string;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** "Friday" when within a week, else "on 20 January" (Pacific time: Dillon's and his agents' time zone). */
export function describeRenewalDay(renewsAt: Date, now: Date = new Date()): string {
  const days = Math.round((renewsAt.getTime() - now.getTime()) / 86_400_000);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "long", day: "numeric", month: "long" }).formatToParts(renewsAt);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = WEEKDAYS.includes(get("weekday")) ? get("weekday") : "";
  const month = MONTHS.includes(get("month")) ? get("month") : "";
  if (days >= 0 && days <= 6 && weekday) return `on ${weekday}`;
  return `on ${get("day")} ${month}`.trim();
}

/** Approved template (§3.3 item 2). Plain text first; the HTML mirrors it with no tracking, no images. */
export function buildIntroRenewalNotice(input: NoticeInput): NoticeMessage {
  const when = describeRenewalDay(input.renewsAt, input.now);
  const banked = Math.max(0, Math.floor(input.bankedCredits));
  const bankedLine = banked > 0 ? ` and your ${banked} banked ${banked === 1 ? "one" : "ones"}` : "";
  const subject = `Your Stagewell intro month ends ${when}`;
  const text = [
    `Your Stagewell intro month ends ${when}.`,
    ``,
    `After that it's ${usd(PRO_MONTHLY_PRICE_USD)}/month, with ${PRO_CREDITS_PER_MONTH} new stagings${bankedLine}.`,
    ``,
    `Keep it, switch to annual (${usd(PRO_ANNUAL_PRICE_USD)}/year, saves ${usd(ANNUAL_SAVING_USD)}) in the app under Settings › Manage plan, or cancel any time before ${when.replace(/^on /, "")} in Settings › Apple Account › Subscriptions.`,
    ``,
    `You are receiving this because California law (Business and Professions Code §17602) requires us to remind you before a promotional price renews at the regular price. Apple does not send this reminder.`,
    ``,
    `Dillon, Stagewell`,
  ].join("\n");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><body style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#111">${text
    .split("\n\n")
    .map((p) => `<p>${esc(p)}</p>`)
    .join("")}</body></html>`;
  return { subject, text, html };
}

// ─── Sender ──────────────────────────────────────────────────────────────────

export interface NoticeSender {
  /** Resolves true when the provider accepted the message. Must never throw with the address in the message. */
  send(to: string, message: NoticeMessage): Promise<boolean>;
  readonly channel: "email";
  readonly name: string;
}

const RESEND_TIMEOUT_MS = 10_000;

/**
 * Resend HTTPS API (one of the three approved senders in AGENTS.md: gmail helper,
 * Resend, nodemailer). No SDK: a single POST. Returns null when not configured so
 * the cron queues notices instead of silently skipping them.
 */
export function resendSender(opts: { apiKey?: string; from?: string; fetchImpl?: typeof fetch } = {}): NoticeSender | null {
  const apiKey = opts.apiKey ?? env.RESEND_API_KEY;
  const from = opts.from ?? env.NOTICE_FROM_EMAIL;
  if (!apiKey || !from) return null;
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    channel: "email",
    name: "resend",
    async send(to, message) {
      try {
        const res = await doFetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from, to: [to], subject: message.subject, text: message.text, html: message.html }),
          signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
        });
        if (!res.ok) {
          console.error(`[Notice] resend returned ${res.status}`);
          return false;
        }
        return true;
      } catch (err) {
        console.error(`[Notice] resend failed: ${err instanceof Error ? err.name : "error"}`);
        return false;
      }
    },
  };
}
