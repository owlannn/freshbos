import { describe, expect, it } from "vite-plus/test";
import { rateLimitIp } from "./client-ip";
import { durableRateLimit, MAX_RATE_BUCKETS, rateLimit } from "./services/auth-store";
import { createTestApp } from "./test-utils";

describe("rate-limit keys for client addresses", () => {
  it("count an IPv6 address as its /64, however it's written", () => {
    const key = rateLimitIp("2001:db8:1:2::1");
    expect(key).toBe("2001:db8:1:2::/64");
    for (const ip of [
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
      "2001:0DB8:0001:0002:0:0:0:abcd",
      "2001:db8:1:2::a:b",
      "2001:db8:1:2:0:0:1.2.3.4",
      "2001:db8:1:2::1%eth0",
      "[2001:db8:1:2::99]",
    ])
      expect(rateLimitIp(ip), ip).toBe(key);
    expect(rateLimitIp("2001:db8:1:3::1")).not.toBe(key);
    expect(rateLimitIp("::1")).toBe("0:0:0:0::/64");
  });

  it("keep IPv4 (also IPv4-mapped IPv6) as is, and pass anything else through", () => {
    expect(rateLimitIp("198.51.100.7")).toBe("198.51.100.7");
    expect(rateLimitIp("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(rateLimitIp("::ffff:c633:6407")).toBe("198.51.100.7");
    expect(rateLimitIp("unknown")).toBe("unknown");
    expect(rateLimitIp("")).toBe("unknown");
    expect(rateLimitIp(null)).toBe("unknown");
    expect(rateLimitIp("1:2:3")).toBe("1:2:3");
    expect(rateLimitIp("1::2::3")).toBe("1::2::3");
  });

  it("make every address of one /64 share a limit and a single durable row", () => {
    const scope = {};
    let allowed = 0;
    for (let i = 0; i < 100; i++)
      if (rateLimit(scope, `public:doc:${rateLimitIp(`2001:db8::${i.toString(16)}`)}`, 20, 60_000))
        allowed++;
    expect(allowed).toBe(20);

    const app = createTestApp();
    try {
      let durableAllowed = 0;
      for (let i = 0; i < 15; i++) {
        const key = `login-ip:${rateLimitIp(`2001:db8:abcd:1::${(i + 1).toString(16)}`)}`;
        if (durableRateLimit(app.sqlite, key, 5, 60_000).allowed) durableAllowed++;
      }
      expect(durableAllowed).toBe(5);
      const rows = app.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_rate_limits").get() as {
        n: number;
      };
      expect(rows.n).toBe(1);
    } finally {
      app.close();
    }
  });
});

describe("the in-memory limiter", () => {
  it("stays in bounds and fast when flooded with new keys", () => {
    const scope = {};
    const started = performance.now();
    for (let i = 0; i < MAX_RATE_BUCKETS * 5; i++) rateLimit(scope, `flood:${i}`, 5, 60_000);
    // A scan of the whole map on every request took seconds here.
    expect(performance.now() - started).toBeLessThan(2000);
    // A known key keeps counting.
    for (let i = 0; i < 5; i++) expect(rateLimit(scope, "steady", 5, 60_000)).toBe(true);
    expect(rateLimit(scope, "steady", 5, 60_000)).toBe(false);
  });
});
