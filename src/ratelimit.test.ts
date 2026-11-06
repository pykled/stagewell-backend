import { describe, expect, test } from "bun:test";
import { SlidingWindowLimiter, InflightLimiter, clientIp, resolveClientIp, parseTrustIpHeader, IpHeaderReporter } from "./lib/ratelimit";

describe("SlidingWindowLimiter", () => {
  test("allows max events per window, then refuses, then recovers", () => {
    let t = 1_000_000;
    const lim = new SlidingWindowLimiter(3, 60_000, () => t);
    expect(lim.take("a")).toBe(true);
    expect(lim.take("a")).toBe(true);
    expect(lim.take("a")).toBe(true);
    expect(lim.take("a")).toBe(false);
    expect(lim.count("a")).toBe(3);
    expect(lim.take("b")).toBe(true); // independent key
    t += 60_001;
    expect(lim.take("a")).toBe(true);
  });

  test("untake gives back the most recent slot (replays / 409s must not count) (Checker MED-2)", () => {
    let t = 1_000_000;
    const lim = new SlidingWindowLimiter(2, 60_000, () => t);
    expect(lim.take("u")).toBe(true);
    expect(lim.take("u")).toBe(true);
    expect(lim.take("u")).toBe(false);
    lim.untake("u");
    expect(lim.count("u")).toBe(1);
    expect(lim.take("u")).toBe(true);
    lim.untake("nobody"); // harmless on an unknown key
    expect(lim.count("nobody")).toBe(0);
  });

  test("key map is capped: new keys evict the oldest instead of growing without bound (Checker LOW-1)", () => {
    let t = 0;
    const lim = new SlidingWindowLimiter(2, 60_000, () => t, 100);
    for (let i = 0; i < 1000; i++) lim.take(`k${i}`);
    expect(lim.size).toBeLessThanOrEqual(100);
    // The newest keys survive; limiting still works for them.
    expect(lim.count("k999")).toBe(1);
    expect(lim.take("k999")).toBe(true);
    expect(lim.take("k999")).toBe(false);
  });

  test("sweep drops idle keys", () => {
    let t = 0;
    const lim = new SlidingWindowLimiter(1, 1000, () => t);
    lim.take("x");
    expect(lim.size).toBe(1);
    t = 5000;
    lim.sweep();
    expect(lim.size).toBe(0);
  });
});

describe("InflightLimiter", () => {
  test("caps concurrency per key and releases", () => {
    const lim = new InflightLimiter(2);
    expect(lim.acquire("u")).toBe(true);
    expect(lim.acquire("u")).toBe(true);
    expect(lim.acquire("u")).toBe(false);
    lim.release("u");
    expect(lim.acquire("u")).toBe(true);
    lim.release("u"); lim.release("u"); lim.release("u"); // over-release is harmless
    expect(lim.current("u")).toBe(0);
  });
});

describe("clientIp", () => {
  const hdr = (v?: string) => (name: string) => (name.toLowerCase() === "x-forwarded-for" ? v : undefined);
  test("first hop of X-Forwarded-For", () => {
    expect(clientIp(hdr("203.0.113.9, 10.0.0.1"))).toBe("203.0.113.9");
    expect(clientIp(hdr("2001:db8::1"))).toBe("2001:db8::1");
  });
  test("X-Real-IP alone is still accepted when nothing contradicts it", () => {
    expect(clientIp((n) => (n.toLowerCase() === "x-real-ip" ? "[2001:db8::2]" : undefined))).toBe("2001:db8::2");
  });

  test("garbage never becomes a shared bucket: an unresolvable client gets a per-request key (Checker MED-A)", () => {
    const a = resolveClientIp(hdr("not an ip"));
    const b = resolveClientIp(hdr("x".repeat(500)));
    const c = resolveClientIp(hdr(undefined));
    for (const r of [a, b, c]) {
      expect(r.trusted).toBe(false);
      expect(r.source).toBe("none");
      expect(r.ip).not.toBe("invalid");
      expect(r.ip).not.toBe("unknown");
    }
    expect(new Set([a.ip, b.ip, c.ip]).size).toBe(3);
  });
});

// Header fixture: { xff, real, fastly } → header getter (case-insensitive like Hono's).
const headers = (h: { xff?: string; real?: string; fastly?: string }) => (name: string) => {
  const n = name.toLowerCase();
  if (n === "x-forwarded-for") return h.xff;
  if (n === "x-real-ip") return h.real;
  if (n === "fastly-client-ip") return h.fastly;
  return undefined;
};

describe("resolveClientIp (Checker MED-A: one trusted source, chosen by TRUST_IP_HEADER)", () => {
  test("default mode is xff-first: the first XFF hop wins even when X-Real-IP disagrees (Fastly-in-path pattern)", () => {
    // Railway forum pattern: X-Real-IP = Fastly edge IP, XFF first hop = the real client.
    const r = resolveClientIp(headers({ xff: "203.0.113.9, 151.101.1.1", real: "151.101.1.1" }));
    expect(r.ip).toBe("203.0.113.9");
    expect(r.source).toBe("xff-first");
    expect(r.trusted).toBe(true);
    expect(r.disagree).toBe(true);
  });

  test("agreeing headers report disagree=false", () => {
    const r = resolveClientIp(headers({ xff: "203.0.113.9", real: "203.0.113.9" }));
    expect(r.ip).toBe("203.0.113.9");
    expect(r.disagree).toBe(false);
  });

  test("X-Real-IP is ignored when Fastly-Client-Ip is present (unless x-real-ip is configured explicitly)", () => {
    const h = headers({ real: "151.101.1.1", fastly: "203.0.113.5" });
    expect(resolveClientIp(h).ip).toBe("203.0.113.5");
    expect(resolveClientIp(h).source).toBe("fastly-client-ip");
    expect(resolveClientIp(h, "x-real-ip").ip).toBe("151.101.1.1");
  });

  test("X-Real-IP is ignored when it disagrees with a valid XFF first hop, used when XFF is garbage", () => {
    expect(resolveClientIp(headers({ xff: "203.0.113.9", real: "151.101.1.1" })).ip).toBe("203.0.113.9");
    const r = resolveClientIp(headers({ xff: "<script>", real: "203.0.113.7" }));
    expect(r.ip).toBe("203.0.113.7");
    expect(r.source).toBe("x-real-ip");
    expect(r.trusted).toBe(true);
  });

  test("every source goes through the IP-literal check; ports and brackets are stripped", () => {
    expect(resolveClientIp(headers({ xff: "203.0.113.9:4433" })).ip).toBe("203.0.113.9");
    expect(resolveClientIp(headers({ real: "[2001:db8::2]" })).ip).toBe("2001:db8::2");
    expect(resolveClientIp(headers({ fastly: "junk" }), "fastly-client-ip").trusted).toBe(false);
  });

  test("explicit modes: x-real-ip and fastly-client-ip are preferred, XFF first hop is their fallback", () => {
    const h = headers({ xff: "203.0.113.9", real: "198.51.100.1", fastly: "192.0.2.1" });
    expect(resolveClientIp(h, "x-real-ip").ip).toBe("198.51.100.1");
    expect(resolveClientIp(h, "fastly-client-ip").ip).toBe("192.0.2.1");
    expect(resolveClientIp(headers({ xff: "203.0.113.9" }), "x-real-ip").ip).toBe("203.0.113.9");
    expect(resolveClientIp(headers({ xff: "203.0.113.9" }), "fastly-client-ip").ip).toBe("203.0.113.9");
  });

  test("parseTrustIpHeader accepts the three modes and falls back to xff-first", () => {
    expect(parseTrustIpHeader("x-real-ip")).toBe("x-real-ip");
    expect(parseTrustIpHeader("FASTLY-CLIENT-IP")).toBe("fastly-client-ip");
    expect(parseTrustIpHeader("xff-first")).toBe("xff-first");
    expect(parseTrustIpHeader("bogus")).toBe("xff-first");
    expect(parseTrustIpHeader(undefined)).toBe("xff-first");
  });

  test("the header report is fingerprint-only and at most once per hour per outcome", () => {
    let t = 1_000_000;
    const lines: string[] = [];
    const rep = new IpHeaderReporter(() => t, 60 * 60 * 1000, (l) => lines.push(l));
    const disagree = resolveClientIp(headers({ xff: "203.0.113.9, 151.101.1.1", real: "151.101.1.1" }));
    const agree = resolveClientIp(headers({ xff: "203.0.113.9", real: "203.0.113.9" }));
    expect(rep.note(disagree)).toBe(true);
    expect(rep.note(disagree)).toBe(false); // same hour, same outcome → silent
    expect(rep.note(agree)).toBe(true); // a different outcome gets its own line
    expect(rep.note(agree)).toBe(false);
    t += 60 * 60 * 1000 + 1;
    expect(rep.note(disagree)).toBe(true);
    expect(lines.length).toBe(3);
    for (const l of lines) {
      expect(l).not.toContain("203.0.113.9");
      expect(l).not.toContain("151.101.1.1");
      expect(l).toMatch(/agree=(true|false)/);
      expect(l).toMatch(/mode=xff-first/);
      expect(l).toMatch(/xff_first=[0-9a-f]{8}/);
    }
    expect(lines[0]).toContain("agree=false");
    expect(lines[1]).toContain("agree=true");
  });
});
