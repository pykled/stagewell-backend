/**
 * Local preview of the public listing page with fixture data, no Supabase.
 *
 *   bun run scripts/preview-listing-page.ts            # http://127.0.0.1:8793/l/paid and /l/free
 *   PORT=8800 bun run scripts/preview-listing-page.ts
 *
 * Binds to 127.0.0.1 only (AGENTS rule). Serves the three demo rooms from
 * public/demo; the `free` variant runs the staged photos through the real
 * server-side watermark so the free-tier page can be eyeballed. `/l/empty`
 * shows the placeholder agent card and the no-rooms state.
 */
import { renderListingPage, type AgentCard, type Room } from "../src/routes/listing-page";
import { watermarkJpeg } from "../src/lib/watermark";

const DEMO_DIR = new URL("../public/demo/", import.meta.url);
const port = Number(process.env.PORT) || 8793;

const rooms: Room[] = [
  { imageId: "living", roomType: "living-room", style: "modern", hasBefore: true },
  { imageId: "coastal", roomType: "bedroom", style: "coastal", hasBefore: true },
  { imageId: "loft", roomType: "office", style: "industrial", hasBefore: false },
];
const agent: AgentCard = { name: "Dillon L.", brokerage: "Keller Williams", license: "02445378", phone: "(619) 555-0142" };
const empty: AgentCard = { name: null, brokerage: null, license: null, phone: null };

const pages: Record<string, { title: string; rooms: Room[]; agent: AgentCard; watermarked: boolean }> = {
  paid: { title: "1428 Alder Ct", rooms, agent, watermarked: false },
  free: { title: "1428 Alder Ct", rooms, agent, watermarked: true },
  empty: { title: "Untitled Listing", rooms: [], agent: empty, watermarked: true },
};

const marked = new Map<string, Uint8Array>();

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/l\/(paid|free|empty)(?:\/img\/([a-z]+)\/(before|after))?$/);
    if (!m) return new Response("Try /l/paid, /l/free or /l/empty", { status: 404 });
    const [, id, imageId, kind] = m;
    const page = pages[id!]!;
    if (!imageId) {
      const html = renderListingPage({ base: url.origin, listingId: id!, title: page.title, rooms: page.rooms, agent: page.agent, watermarked: page.watermarked });
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex, nofollow" } });
    }
    const f = Bun.file(new URL(`${imageId}-${kind}.jpg`, DEMO_DIR));
    if (!(await f.exists())) return new Response("Not found", { status: 404 });
    if (page.watermarked && kind === "after") {
      let bytes = marked.get(imageId!);
      if (!bytes) {
        const out = await watermarkJpeg(new Uint8Array(await f.arrayBuffer()));
        if (!out) return new Response("Unavailable", { status: 503 });
        marked.set(imageId!, out);
        bytes = out;
      }
      return new Response(bytes.buffer as ArrayBuffer, { headers: { "Content-Type": "image/jpeg" } });
    }
    return new Response(f, { headers: { "Content-Type": "image/jpeg" } });
  },
});

console.log(`listing page preview on http://127.0.0.1:${port}/l/paid  /l/free  /l/empty`);
