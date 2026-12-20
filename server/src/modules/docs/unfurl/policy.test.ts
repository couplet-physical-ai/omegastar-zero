import { describe, expect, test } from "bun:test";

import type { netpolicy } from "../../../lib/docmodel/index.ts";
import { type SocketAddr, build, check, parseIp, publicAddr, resolve } from "./policy.ts";

const v4 = (a: number, b: number, c: number, d: number): SocketAddr => ({ ip: `${a}.${b}.${c}.${d}`, port: 443 });
const v6 = (ip: string, scope: number): SocketAddr => ({ ip: scope === 0 ? ip : `${ip}%${scope}`, port: 443 });

function parts(s: string, host: string): netpolicy.UrlParts {
  const hostStart = s.indexOf(host);
  return {
    scheme: "Https",
    hostStart,
    hostEnd: hostStart + host.length,
    lastDot: hostStart + host.lastIndexOf("."),
    port: 443,
    restStart: hostStart + host.length,
    restEnd: s.length,
  };
}

describe("unfurl policy", () => {
  test("url policy table", () => {
    const ok: [string, string][] = [
      ["https://Example.COM/A?b=C#frag", "https://example.com/A?b=C"],
      ["  http://www.example.org  ", "http://www.example.org/"],
      ["https://example.com:443/x", "https://example.com/x"],
      ["http://example.com:443/x", "http://example.com:443/x"],
    ];
    for (const [raw, key] of ok) {
      expect([raw, check(raw, [])?.key]).toEqual([raw, key]);
    }
    const refused = [
      "ftp://example.com/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://localhost/",
      "https://printer.local/",
      "https://intranet.internal/",
      "https://example.com:8080/",
      "https://user:pw@example.com/",
      "https://exa mple.com/",
      "javascript:alert(1)",
      "https://example/",
      "https://0x7f.0.0.1/",
      "https://2130706433/",
      "https://work.example.com/",
      "https://docs.work.example.com/x",
    ];
    for (const raw of refused) {
      expect([raw, check(raw, ["work.example.com"])]).toEqual([raw, null]);
    }
    expect(check("https://notwork.example.com/", ["work.example.com"])).not.toBeNull();
    expect(check("HTTP://AB.IO/Path", [])?.key).toBe("http://ab.io/Path");
    expect(check("HTTP://A.IO/Path", [])?.key).toBe("http://a.io/Path");
    const long = `https://example.com/${"a".repeat(2100)}`;
    expect(check(long, [])).toBeNull();
    expect(check("https://www.example.com/", [])?.domain()).toBe("example.com");
    expect(check("https://example.com/", [])?.domain()).toBe("example.com");
  });

  test("redirects resolve against the page", () => {
    const base = new URL("https://example.com/a/b");
    const key = (raw: string): string | null => resolve(raw, base, ["work.example.com"])?.key ?? null;
    expect(key("c")).toBe("https://example.com/a/c");
    expect(key("/root")).toBe("https://example.com/root");
    expect(key("//other.example.org/x")).toBe("https://other.example.org/x");
    expect(key("http://127.0.0.1/")).toBeNull();
    expect(key("https://work.example.com/")).toBeNull();
    expect(key("   ")).toBeNull();
    const edge = `https://example.com/${"a".repeat(2048 - 20)}`;
    expect(edge.length).toBe(2048);
    expect(key(edge)).toBe(edge);
    expect(key(`/${"a".repeat(2100)}`)).toBeNull();
  });

  test("address policy blocks every special range", () => {
    for (const blocked of [
      v4(127, 0, 0, 1),
      v4(10, 1, 2, 3),
      v4(172, 16, 0, 1),
      v4(192, 168, 1, 1),
      v4(169, 254, 169, 254),
      v4(100, 64, 0, 1),
      v4(0, 0, 0, 0),
      v4(224, 0, 0, 1),
      v4(255, 255, 255, 255),
    ]) {
      expect([blocked.ip, publicAddr(blocked)]).toEqual([blocked.ip, false]);
    }
    expect(publicAddr(v4(93, 184, 216, 34))).toBe(true);
    for (const blocked of ["::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1"]) {
      expect([blocked, publicAddr(v6(blocked, 0))]).toEqual([blocked, false]);
    }
    expect(publicAddr(v6("2606:4700::1111", 0))).toBe(true);
    // a zone id is link-local
    expect(publicAddr(v6("2606:4700::1111", 3))).toBe(false);
  });

  // Not a Rust test: the BlockList glue. A zoned address is refused before the lists are asked (a BlockList answers
  // "not blocked" for it), and IPv4 answers are never checked against the IPv6 rules (`::/3` holds `::ffff:a.b.c.d`).
  test("zoned addresses are refused and ipv4 answers keep their own rules", () => {
    for (const zoned of ["fe80::1%eth0", "2606:4700::1111%eth0", "::1%25", "fe80::1%0", "::1%0", "::ffff:127.0.0.1%0"]) {
      expect([zoned, publicAddr({ ip: zoned, port: 443 })]).toEqual([zoned, false]);
    }
    // release notes: a zone written as `%0` or `%` is refused too (a resolver writes scope 0 without one).
    expect(publicAddr({ ip: "2606:4700::1111%0", port: 443 })).toBe(false);
    for (const ip of ["::1.2.3.4", "1.2.3.4%0", "127.1", "0x7f.0.0.1", "[::1]", ""]) {
      expect([ip, publicAddr({ ip, port: 443 })]).toEqual([ip, false]);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "223.255.255.255", "2001:4860:4860::8888"]) {
      expect([ip, publicAddr({ ip, port: 443 })]).toEqual([ip, true]);
    }
  });

  // Not a Rust test: IP literals stay refused after the URL parser normalizes them, blocked names after it maps them,
  // and userinfo in every spelling.
  test("urls are checked as the parser reads them", () => {
    for (const raw of [
      "http://0x7f.1/",
      "http://127.1/",
      "http://017700000001/",
      "http://%30x7f.0.0.1/",
      "http://0x7f%2e0.0.1/",
      "http://1.2.3.4./",
      "http://0/",
      "http://0x/",
      "http://[::ffff:127.0.0.1]/",
      "http://[0:0:0:0:0:ffff:7f00:1]/",
      "http://[fe80::1%25eth0]/",
      "http://www.0x1f/",
      "http://example.123/",
      "http://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54/",
      "http://x.\uff4c\uff4f\uff43\uff41\uff4c/",
      "http://localhost./",
      "http://a%2e.com/",
      "http://a%62.com/",
      "http://user%40x@example.com/",
      "https://:@example.com/",
      "http://127.0.0.1%2f@example.com/",
      "http://example.com:80@127.0.0.1/",
      "http://127.0.0.1#@example.com/",
      "http://127.0.0.1\\@example.com/",
      "http://example.com\\@evil.com/",
      "http://example.com:443\\@127.0.0.1/",
      "http://example.com:80:80/",
      "http://example.com:080/",
      "http://example.com:/",
      "http:example.com/",
      "http://a!b.com/",
      "http://a{b}.com/",
      "http://-a.example.com/",
    ]) {
      expect([raw, check(raw, [])]).toEqual([raw, null]);
    }
    // An accepted key reads back to itself.
    for (const raw of ["https://Example.COM/A?b=C#frag", "http://example.com:443/x", "https://example.com?x", "https://example.com/a/../{b}"]) {
      const safe = check(raw, []);
      expect([raw, safe !== null && check(safe.key, [])?.key === safe.key]).toEqual([raw, true]);
    }
  });

  test("the parser must see the checked origin", () => {
    const ok = "https://example.com/x";
    expect(build(ok, parts(ok, "example.com"))?.key).toBe(ok);
    const upper = "https://EXAMPLE.com/x";
    expect(build(upper, parts(upper, "EXAMPLE.com"))).toBeNull();
    const userinfo = "https://u@example.com/x";
    expect(build(userinfo, parts(userinfo, "u@example.com"))).toBeNull();
    const wrongPort = { ...parts(ok, "example.com"), port: 80 };
    expect(build(ok, wrongPort)?.key).toBe("https://example.com:80/x");
  });

  // Not a Rust test: the address parser reads what `std::net` reads.
  test("addresses parse as std net reads them", () => {
    expect(parseIp("93.184.216.34")).toEqual({ v6: false, value: 0x5db8d822n, zoned: false, zone: "" });
    expect(parseIp("::ffff:1.2.3.4")?.value).toBe(0xffff_0102_0304n);
    expect(parseIp("2001:db8::1")?.value).toBe((0x2001_0db8n << 96n) | 1n);
    expect(parseIp("fe80::1%eth0")?.zoned).toBe(true);
    expect(parseIp("::1.2.3.4")?.value).toBe(0x0102_0304n);
    expect(parseIp("fe80::1%")).toEqual({ v6: true, value: (0xfe80n << 112n) | 1n, zoned: false, zone: "" });
    expect(parseIp("fe80::1%0")?.zoned).toBe(false);
    for (const bad of ["1.2.3", "01.2.3.4", "256.1.1.1", "1::2::3", ":::", "1:2:3:4:5:6:7:8:9", "x", "1.2.3.4%eth0", "[::1]", " 1.2.3.4"]) {
      expect([bad, parseIp(bad)]).toEqual([bad, null]);
    }
  });
});
