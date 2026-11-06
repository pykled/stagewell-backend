/**
 * Operator alerts → Discord via an env-configured webhook.
 *
 * DISCORD_ALERT_WEBHOOK_URL is preferred; DISCORD_WEBHOOK_URL (the Smartlead
 * ping hook) is the fallback so an alert never goes nowhere when only one is set.
 * The URL is never logged; failures log the HTTP status only.
 */
import { env } from "../env";

const ALERT_TIMEOUT_MS = 5000;

export function alertWebhookUrl(): string | undefined {
  return env.DISCORD_ALERT_WEBHOOK_URL ?? env.DISCORD_WEBHOOK_URL;
}

export async function postDiscordAlert(content: string): Promise<boolean> {
  const url = alertWebhookUrl();
  if (!url) {
    console.warn("[Alert] no DISCORD_ALERT_WEBHOOK_URL / DISCORD_WEBHOOK_URL set; alert not delivered");
    return false;
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] as string[] } }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`[Alert] Discord webhook returned ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[Alert] Discord webhook failed: ${err instanceof Error ? err.name : "error"}`);
    return false;
  }
}
