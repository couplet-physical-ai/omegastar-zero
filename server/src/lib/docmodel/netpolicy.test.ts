import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  MAX_HOST,
  MAX_LABEL,
  MAX_URL,
  Scheme,
  checkUrl,
  isPublicIp,
  isPublicV4,
  isPublicV6,
  type UrlParts,
} from "./netpolicy.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const OWN = [encoder.encode("intra.example.org")];
const V4_RANGES: readonly (readonly [string, string])[] = [
  ["0.0.0.0", "0.255.255.255"],
  ["10.0.0.0", "10.255.255.255"],
  ["100.64.0.0", "100.127.255.255"],
  ["127.0.0.0", "127.255.255.255"],
  ["169.254.0.0", "169.254.255.255"],
  ["172.16.0.0", "172.31.255.255"],
  ["192.0.0.0", "192.0.0.255"],
  ["192.0.2.0", "192.0.2.255"],
  ["192.88.99.0", "192.88.99.255"],
  ["192.168.0.0", "192.168.255.255"],
  ["198.18.0.0", "198.19.255.255"],
  ["198.51.100.0", "198.51.100.255"],
  ["203.0.113.0", "203.0.113.255"],
  ["224.0.0.0", "239.255.255.255"],
  ["240.0.0.0", "255.255.255.255"],
];
const V6_PUBLIC: readonly (readonly [string, string])[] = [
  ["2000::", "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
  ["2001:200::", "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff"],
  ["2001:db9::", "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
  ["2003::", "3ffd:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
  ["3fff:1000::", "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
];

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: got ${String(actual)}, expected ${String(expected)}`);
}

function v4(address: string): number {
  return address.split(".").reduce((value, part) => ((value * 256 + Number(part)) >>> 0), 0);
}

function v6(address: string): bigint {
  let text = address;
  if (text.includes(".")) {
    const at = text.lastIndexOf(":");
    const octets = text.slice(at + 1).split(".").map(Number);
    const high = (octets[0]! << 8) | octets[1]!;
    const low = (octets[2]! << 8) | octets[3]!;
    text = `${text.slice(0, at + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = text.split("::");
  const left = halves[0] ? halves[0]!.split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1]!.split(":") : [];
  const groups = halves.length === 2
    ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
    : left;
  assert(groups.length === 8, `invalid test IPv6 address ${address}`);
  let result = 0n;
  for (const group of groups) result = (result << 16n) | BigInt(`0x${group || "0"}`);
  return result;
}

function v4Oracle(a: number): boolean {
  return !V4_RANGES.some(([lo, hi]) => v4(lo) <= a && a <= v4(hi));
}

function assertLemmas(s: Uint8Array, p: UrlParts): void {
  const prefix = p.scheme === Scheme.Https ? "https://" : "http://";
  expect(decoder.decode(s.subarray(0, p.hostStart))).toBe(prefix);
  expect(s.length).toBeLessThanOrEqual(MAX_URL);
  assert(s.every((b) => b >= 0x21 && b <= 0x7e && b !== 0x5c), "URL bytes are printable ASCII except backslash");
  assert(!s.subarray(p.hostStart, p.restStart).includes(0x40), "no userinfo");
  assert(p.port === 80 || p.port === 443, "accepted port");
  assertHostLemmas(s, p);
  assert(p.restStart === s.length || [0x2f, 0x3f, 0x23].includes(s[p.restStart]!), "rest starts at a delimiter");
  assert(!s.subarray(p.restStart, p.restEnd).includes(0x23), "rest excludes fragment");
  assert(p.restEnd === s.length || s[p.restEnd] === 0x23, "rest ends at fragment or end");
}

function assertHostLemmas(s: Uint8Array, p: UrlParts): void {
  const host = s.subarray(p.hostStart, p.hostEnd);
  assert(host.every((b) => ![0x5b, 0x5d, 0x3a, 0x40].includes(b)), "no literal syntax");
  assert(!host.every((b) => (b >= 0x30 && b <= 0x39) || b === 0x2e), "no dotted IPv4");
  assert(p.hostStart < p.lastDot && p.lastDot + 1 < p.hostEnd, "at least two host labels");
  assert(s[p.lastDot] === 0x2e, "last dot is a dot");
  const lastBytes = s.subarray(p.lastDot + 1, p.hostEnd);
  assert(!lastBytes.includes(0x2e), "last label has no dot");
  const last = decoder.decode(lastBytes);
  assert(!NUMBER.test(last), "the last label is no number");
}

const NAME = /^([a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$/u;
const NUMBER = /^([0-9]+|0x[0-9a-f]*)$/u;

function hostOracle(host: string): boolean {
  const last = host.split(".").at(-1) ?? "";
  return NAME.test(host) && encoder.encode(host).length <= MAX_HOST && !NUMBER.test(last);
}

const REFUSED: readonly string[] = [
  "",
  "   ",
  "ftp://example.com/",
  "javascript:alert(1)",
  "data:image/png;base64,AAAA",
  "file:///etc/passwd",
  "//example.com/x",
  "example.com",
  "http://",
  "http:///path",
  "http://127.0.0.1/",
  "HTTP://127.0.0.1/",
  "HTTPS://EXAMPLE.COM/",
  "http://127.1/",
  "http://0x7f.0.0.1/",
  "http://0x7f000001/",
  "http://2130706433/",
  "http://017700000001/",
  "http://1.2.3.4.5/",
  "http://www.0x1f/",
  "http://a.0x/",
  "http://[::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[fd00:ec2::254]/",
  "http://169.254.169.254/latest/meta-data/",
  "http://user@example.com/",
  "http://user:pass@example.com/",
  "http://example.com@evil.com/",
  "http://evil.com:80@example.com/",
  "http://example.com:8080/",
  "https://example.com:8443/",
  "http://example.com:0/",
  "http://example.com:/",
  "http://example.com:080/",
  "http://example.com:80:80/",
  "http://localhost/",
  "http://LOCALHOST:80/",
  "http://foo.localhost/",
  "http://printer.local/",
  "http://db.internal/",
  "http://x.localdomain/",
  "http://wiki.intranet/",
  "http://a.private/",
  "http://hr.corp/",
  "http://nas.home/",
  "http://router.lan/",
  "http://x.home.arpa/",
  "http://1.0.0.127.in-addr.arpa/",
  "http://site.test/",
  "http://www.example/",
  "https://name.invalid/1",
  "http://abcdefgh.onion/",
  "https://intra.example.org/",
  "https://wiki.intra.example.org/page",
  "http://example.com./",
  "http://.example.com/",
  "http://exa..mple.com/",
  "http://-bad.example.com/",
  "http://bad-.example.com/",
  "http://example.com_/",
  "http://a%62.com/",
  "http://a!b.com/",
  "http://a[b.com/",
  "http://Example.com/",
  "http://exa~mple.com/",
  "http://single/",
  "http://bücher.de/",
  "http://例え.jp/",
  "http://exa mple.com/",
  "http://example.com/a b",
  "http://example.com\\@evil.com/",
  "http://example.com/a\\b",
  "http://example.com/\u0001",
  "http://example.com/\u007f",
];

const ACCEPTED: readonly (readonly [string, string, number, string])[] = [
  ["https://example.com", "example.com", 443, ""],
  ["https://www.example.com/Path?Q=1#frag", "www.example.com", 443, "/Path?Q=1"],
  ["https://example.com#frag", "example.com", 443, ""],
  ["http://example.com/x", "example.com", 80, "/x"],
  ["http://example.com:80/x", "example.com", 80, "/x"],
  ["https://example.com:443/x", "example.com", 443, "/x"],
  ["http://example.com:443/x", "example.com", 443, "/x"],
  ["https://xn--bcher-kva.de/", "xn--bcher-kva.de", 443, "/"],
  ["https://medium.com/@user/post", "medium.com", 443, "/@user/post"],
  ["https://a_b.example.org/", "a_b.example.org", 443, "/"],
  ["https://www.example.net/about", "www.example.net", 443, "/about"],
  ["https://example.com?x=1", "example.com", 443, "?x=1"],
  ["https://1.2.3.example.com/", "1.2.3.example.com", 443, "/"],
  ["https://0x7f.example.net/", "0x7f.example.net", 443, "/"],
  ["https://123.com/", "123.com", 443, "/"],
  ["https://shop.latest/", "shop.latest", 443, "/"],
  ["https://example.org/intra.example.org", "example.org", 443, "/intra.example.org"],
  ["https://a.b/~x/%20?y#z#w", "a.b", 443, "/~x/%20?y"],
];

const host = (n: number) => {
  let name = "";
  while (name.length + 64 < n) name += `${"a".repeat(63)}.`;
  name += "b".repeat(n - name.length);
  return `https://${name}/`;
};

const label = (n: number) => `https://${"a".repeat(n)}.com/`;

const url = (n: number) => `https://example.com/${"a".repeat(n - 20)}`;

describe("docmodel netpolicy", () => {
  test("every_ipv4_network_matches_the_blocked_intervals", () => {
    const ranges = V4_RANGES.map(([lo, hi]) => [v4(lo), v4(hi)] as const);
    for (let net = 0; net < 1 << 24; net++) {
      const a = ((net << 8) | ((net ^ (net >> 8)) & 0xff)) >>> 0;
      let publicAddress = true;
      for (const [lo, hi] of ranges) {
        if (lo <= a && a <= hi) {
          publicAddress = false;
          break;
        }
      }
      const actual = isPublicV4(a);
      if (actual !== publicAddress) throw new Error(`IPv4 network ${net}: ${actual} != ${publicAddress}`);
    }
  }, 600_000);

  test("every_ipv4_range_edge_is_exact", () => {
    for (const [lowText, highText] of V4_RANGES) {
      const low = v4(lowText);
      const high = v4(highText);
      assert(!isPublicV4(low) && !isPublicV4(high), `${lowText} ${highText}`);
      for (const address of [(low - 1) >>> 0, (high + 1) >>> 0]) {
        assertEqual(isPublicV4(address), v4Oracle(address), `IPv4 ${address}`);
      }
    }
  });

  test("every_ipv6_prefix_matches_the_public_intervals", () => {
    const second = [0n, 1n, 0x01ffn, 0x0200n, 0x0db7n, 0x0db8n, 0x0db9n, 0x0fffn, 0x1000n, 0x7fffn, 0xfffen, 0xffffn];
    const low = [0n, 1n, (1n << 128n) - 1n >> 32n];
    const publicRanges = V6_PUBLIC.map(([lo, hi]) => [v6(lo), v6(hi)] as const);
    for (let top = 0n; top <= 0xffffn; top++) {
      for (const middle of second) {
        for (const tail of low) {
          const address = (top << 112n) | (middle << 96n) | tail;
          const expected = publicRanges.some(([lo, hi]) => lo <= address && address <= hi);
          assertEqual(isPublicV6(address), expected, `IPv6 ${address.toString(16)}`);
        }
      }
    }
  }, 600_000);

  test("named_ipv4_addresses", () => {
    const refused = [
      "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
      "127.0.0.1", "127.255.255.254", "169.254.169.254", "169.254.170.2", "172.16.0.1", "172.31.255.255",
      "192.0.0.9", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255",
      "198.51.100.7", "203.0.113.5", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    ];
    const publicAddresses = [
      "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255",
      "172.32.0.0", "192.0.1.1", "192.88.98.1", "192.169.0.1", "198.17.255.255", "198.20.0.0",
      "203.0.114.1", "223.255.255.255",
    ];
    for (const address of refused) assert(!isPublicV4(v4(address)), `${address} must be refused`);
    for (const address of publicAddresses) assert(isPublicV4(v4(address)), `${address} is public`);
  });

  test("named_ipv6_addresses", () => {
    const refused = [
      "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::127.0.0.1", "64:ff9b::808:808",
      "64:ff9b:1::1", "100::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1",
      "2002:c000:204::1", "2002:808:808::1", "fc00::1", "fd00:ec2::254", "fd00:ec2::23", "fe80::1",
      "fec0::1", "ff02::1", "3fff::1", "3ffe::1", "4000::1", "1000::1",
    ];
    const publicAddresses = ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001::1", "2001:200::1", "2400:cb00::1"];
    for (const address of refused) assert(!isPublicV6(v6(address)), `${address} must be refused`);
    for (const address of publicAddresses) assert(isPublicV6(v6(address)), `${address} is public`);
  });

  test("refused_urls", () => {
    expect(REFUSED.length).toBeGreaterThanOrEqual(40);
    for (const raw of REFUSED) {
      assertEqual(checkUrl(encoder.encode(raw), OWN), undefined, `${JSON.stringify(raw)} must be refused`);
    }
  });

  test("accepted_urls", () => {
    for (const [raw, hostName, port, rest] of ACCEPTED) {
      const input = encoder.encode(raw);
      const parts = checkUrl(raw, OWN);
      assert(parts !== undefined, `${JSON.stringify(raw)} must pass`);
      expect(decoder.decode(input.subarray(parts.hostStart, parts.hostEnd))).toBe(hostName);
      expect(decoder.decode(input.subarray(parts.restStart, parts.restEnd))).toBe(rest);
      expect(parts.port).toBe(port);
      expect(parts.scheme).toBe(raw.startsWith("https") ? Scheme.Https : Scheme.Http);
      assertLemmas(input, parts);
      expect(checkUrl(input, OWN)).toEqual(parts);
    }
    expect(Scheme.defaultPort(Scheme.Http)).toBe(80);
    expect(Scheme.defaultPort(Scheme.Https)).toBe(443);
  });

  test("the_deployment_names_block_only_themselves_and_below", () => {
    const urlBytes = encoder.encode("https://wiki.intra.example.org/");
    expect(checkUrl(urlBytes, [])).toBeDefined();
    expect(checkUrl(urlBytes, OWN)).toBeUndefined();
    expect(checkUrl(encoder.encode("https://xintra.example.org/"), OWN)).toBeDefined();
  });

  test("the_length_bounds_are_exact", () => {
    expect(encoder.encode(url(MAX_URL)).length).toBe(MAX_URL);
    expect(checkUrl(url(MAX_URL), [])).toBeDefined();
    expect(checkUrl(url(MAX_URL + 1), [])).toBeUndefined();
    expect(checkUrl(label(MAX_LABEL), [])).toBeDefined();
    expect(checkUrl(label(MAX_LABEL + 1), [])).toBeUndefined();
    expect(checkUrl(`https://a.${"b".repeat(MAX_LABEL + 1)}/`, [])).toBeUndefined();
    expect(checkUrl(host(MAX_HOST), [])).toBeDefined();
    expect(checkUrl(host(MAX_HOST + 1), [])).toBeUndefined();
  });

  test("every_short_host_matches_the_name_grammar", () => {
    const alphabet = ["a", "x", "0", "-", "_", ".", "@", ":", "%", "A"];
    const hosts = [""];
    let level = [""];
    for (let depth = 0; depth < 5; depth++) {
      level = level.flatMap((prefix) => alphabet.map((character) => `${prefix}${character}`));
      hosts.push(...level);
    }
    expect(hosts.length).toBe(111_111);
    for (const hostName of hosts) {
      const cases: readonly (readonly [string, number])[] = [
        [`http://${hostName}/`, 80],
        [`https://${hostName}`, 443],
        [`https://${hostName}:80?q`, 80],
      ];
      for (const [urlText, urlPort] of cases) {
        const parts = checkUrl(encoder.encode(urlText), []);
        assertEqual(parts !== undefined, hostOracle(hostName), urlText);
        if (parts) {
          expect(parts.port).toBe(urlPort);
          assertLemmas(encoder.encode(urlText), parts);
        }
      }
    }
  });

  test("every_accepted_url_keeps_the_lemmas", async () => {
    const scheme = fc.constantFrom("http://", "https://", "HTTP://", "ftp://", "");
    const piece = fc.constantFrom(
      "a", "x", "0", "9", "-", "_", ".", "@", ":", ":80", ":443", "[", "]", "/", "?", "#", "%", "\\", " ", "com", "local", "0x", "é",
    );
    const urlStrategy = fc.tuple(scheme, fc.array(piece, { minLength: 0, maxLength: 15 }))
      .map(([prefix, pieces]) => `${prefix}${pieces.join("")}`);
    await fc.assert(fc.property(urlStrategy, (urlText) => {
      const input = encoder.encode(urlText);
      const parts = checkUrl(input, []);
      if (parts) {
        assertLemmas(input, parts);
        const hostText = decoder.decode(input.subarray(parts.hostStart, parts.hostEnd));
        assert(hostOracle(hostText), urlText);
      }
    }), { numRuns: 256 });
  });
});

// Not in the Rust crate: the glue around the built-ins (`node:net` BlockList, the WHATWG URL parser).
describe("docmodel netpolicy glue", () => {
  test("is_public_ip_reads_resolver_answers", () => {
    // Two lists: IPv6 rules (`::/3` holds `::ffff:a.b.c.d`) never see an IPv4 answer.
    for (const ip of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860:0:0:0:0:8888"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
    const refused = [
      "127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::", "fe80::1", "fd00:ec2::254",
      // Embedded IPv4 forms, whatever address they carry: outside `2000::/3` or in a special block, as in Rust.
      "::ffff:8.8.8.8", "::ffff:808:808", "::8.8.8.8", "64:ff9b::8.8.8.8", "2002:808:808::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      // Zone ids: BlockList answers "not blocked" for them. Rust allowed scope 0 (release notes: zone id 0).
      "fe80::1%eth0", "fe80::1%3", "2606:4700::1111%3", "2606:4700::1111%eth0", "2606:4700::1111%0",
      // No address: BlockList reads `127.1` as 127.0.0.1 and answers "not blocked" for text it cannot read.
      "127.1", "2130706433", "0x7f.0.0.1", "01.2.3.4", "[2606:4700::1111]", "8.8.8.8:80", " 8.8.8.8", "", "x",
      "2606:4700::01.2.3.4",
    ];
    for (const ip of refused) expect(isPublicIp(ip), ip).toBe(false);
  });

  test("check_url_refuses_what_the_parser_reads_differently", () => {
    const refused = [
      "https://ex%61mple.com/", "http:example.com/", "https:///example.com/", "https://@example.com/",
      "https://:@example.com/", "https://example.com:0443/", "https://127.1/", "https://0x7f.1/", "http://a.0x1f/",
      "https://example.com\u3002jp/", "https://exa\tmple.com/",
      // release notes: an IDN label the parser refuses (Rust accepted the bytes)
      "https://xn--a.com/",
    ];
    for (const raw of refused) expect(checkUrl(raw, []), raw).toBeUndefined();
  });
});
