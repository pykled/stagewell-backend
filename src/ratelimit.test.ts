import { describe, expect, test } from "bun:test";
import { SlidingWindowLimiter, InflightLimiter, clientIp } from "./lib/ratelimit";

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
  test("garbage collapses to a single bucket instead of minting unlimited keys", () => {
    expect(clientIp(hdr("not an ip"))).toBe("invalid");
    expect(clientIp(hdr("x".repeat(500)))).toBe("invalid");
    expect(clientIp(hdr(undefined))).toBe("unknown");
  });
});
