// env must load first: it installs console redaction before anything can log.
import { env } from "./env";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { revenuecatWebhookRouter } from "./routes/webhook-revenuecat";
import { stageRouter } from "./routes/stage";
import { pagesRouter } from "./routes/pages";
import { listingPageRouter } from "./routes/listing-page";
import { renderDemoPage, serveDemoImage, serveDemoFont } from "./routes/demo-page";
import { demoGoRouter, logDemoView } from "./routes/demo-events";
import { smartleadRouter } from "./routes/webhook-smartlead";
import { cronRouter } from "./routes/cron";
import { geminiGuard } from "./lib/gemini";
import { watermarkStatus } from "./lib/watermark";
import { getSupabaseAdmin } from "./lib/supabase-admin";
import { logger } from "hono/logger";

const app = new Hono();

const DEMO_HOSTS = new Set(["demo.stagewell.app"]);

/** First hop of a (possibly comma-joined) host header, lowercased, port and trailing dot stripped. */
export function isDemoHost(raw: string | undefined): boolean {
  if (!raw) return false;
  const host = (raw.split(",")[0] ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  return DEMO_HOSTS.has(host);
}

// CORS middleware - validates origin against allowlist
app.use(
  "*",
  cors({
    origin: [
      'http://localhost:8081',
      'http://localhost:19006',
      'https://stagewell-backend-production.up.railway.app',
      'https://stagewell-api.railway.app'
    ],
    credentials: true,
  })
);

// Logging (method + path + status; console is redaction-wrapped in env.ts)
app.use("*", logger());

// Unhandled errors: generic body, redacted log line, never a stack or env value in the response.
app.onError((err, c) => {
  console.error("[App] unhandled error:", err);
  return c.json({ error: "server_error", message: "Unexpected error" }, 500);
});

// Health check endpoint. `staging` tells the daily health check whether the
// Gemini guard has paused /api/stage. The reason, counters and ceilings are
// deliberately absent: /health is public and the reason would tell an attacker
// whether their ceiling/breaker attack worked (Checker LOW-3). The reason is in
// the guard log line and the Discord alert.
// `watermark` tells the deploy check whether sharp loaded on this host: free-plan
// staged images on /l/:id are served 503 (never clean) while it is unavailable.
/** Same preconditions /api/stage checks before answering 503 not_configured (key AND Supabase admin). */
export function stagingState(tripped: string | null, hasKey: boolean, hasAdmin: boolean): "paused" | "available" | "not_configured" {
  if (tripped) return "paused";
  return hasKey && hasAdmin ? "available" : "not_configured";
}

app.get("/health", async (c) => {
  const g = geminiGuard.snapshot();
  return c.json({
    status: "ok",
    build: "listing-page+smartlead+demo+sec-hardening+share-page+cents-wm+pricing-v3",
    staging: stagingState(g.tripped, Boolean(env.GEMINI_API_KEY), Boolean(getSupabaseAdmin())),
    watermark: await watermarkStatus(),
  });
});

// Routes
app.route("/api/webhooks/revenuecat", revenuecatWebhookRouter);
app.route("/api/stage", stageRouter);
app.route("/api/smartlead", smartleadRouter); // POST /api/smartlead/reply
app.route("/api/cron", cronRouter); // POST /api/cron/monthly-grants, /api/cron/renewal-notices (Railway cron, x-cron-secret)
app.get("/demo", async (c) => {
  const base = new URL(c.req.url).origin.replace(/^http:\/\/(?!localhost)/, "https://");
  logDemoView(c, "/demo");
  c.header("Cache-Control", "public, max-age=300");
  return c.html(renderDemoPage(base, c.req.query("ct")));
});
// Bare demo host: https://demo.stagewell.app/ (cold-email CTA) serves the demo at the root.
// Every other host falls through, so `/` stays a 404 there exactly as before.
app.get("/", async (c, next) => {
  if (!isDemoHost(c.req.header("x-forwarded-host") ?? c.req.header("host"))) return next();
  const base = new URL(c.req.url).origin.replace(/^http:\/\/(?!localhost)/, "https://");
  logDemoView(c, "/");
  c.header("Cache-Control", "public, max-age=300");
  return c.html(renderDemoPage(base, c.req.query("ct")));
});
app.get("/demo/img/:file", (c) => serveDemoImage(c.req.param("file")));
app.get("/demo/fonts/:file", (c) => serveDemoFont(c.req.param("file")));
app.route("/go", demoGoRouter); // demo CTA: GET = no-JS redirect to the App Store, POST = sendBeacon tap count
app.route("/l", listingPageRouter); // GET /l/:listingId — public shareable listing page
app.route("/", pagesRouter); // GET /privacy, GET /terms, GET /contact

const port = Number(process.env.PORT) || 3000;

export default {
  port,
  fetch: app.fetch,
  // Staged photos arrive as multipart; the image cap is STAGE_MAX_IMAGE_MB (10) + form overhead.
  maxRequestBodySize: 16 * 1024 * 1024,
};
