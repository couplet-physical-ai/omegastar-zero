import { describe, expect, test } from "bun:test";

import { isIpv6, parseIpAddr, parseIpv4Addr, parseIpv6Addr, SocketAddr } from "./net.ts";
import { chunkDigests, CHUNK, corpus } from "./testdata/net/corpus.ts";
import oracle from "./testdata/net/oracle.json";

// Expected values come from Rust's `IpAddr::from_str` / `SocketAddr::from_str` and their `Display`.
describe("parseIpAddr", () => {
  const cases: [string, string | null][] = [
    ["1.2.3.4", "1.2.3.4"],
    ["0.0.0.0", "0.0.0.0"],
    ["255.255.255.255", "255.255.255.255"],
    ["192.0.2.10", "192.0.2.10"],
    ["01.2.3.4", null],
    ["0001.2.3.4", null],
    ["256.1.1.1", null],
    ["1.2.3", null],
    ["1.2.3.4.5", null],
    [" 1.2.3.4", null],
    ["1.2.3.4 ", null],
    ["", null],
    ["::", "::"],
    ["::1", "::1"],
    ["1::", "1::"],
    ["1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8"],
    ["1:2:3:4:5:6:7::", "1:2:3:4:5:6:7:0"],
    ["::2:3:4:5:6:7:8", "0:2:3:4:5:6:7:8"],
    ["1:2:3:4:5:6:7:8:9", null],
    ["1::2::3", null],
    [":::", null],
    ["::ffff:1.2.3.4", "::ffff:1.2.3.4"],
    ["::1.2.3.4", "::102:304"],
    ["1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:102:304"],
    ["1:2:3:4:5:6:7:1.2.3.4", null],
    ["1:2:3:4:5::1.2.3.4", "1:2:3:4:5:0:102:304"],
    ["1:2:3:4:5:6::1.2.3.4", null],
    ["1.2.3.4::", null],
    ["::ffff:01.2.3.4", null],
    ["::00000", null],
    ["::0000", "::"],
    ["2001:DB8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["0:0:1:0:0:0:1:0", "0:0:1::1:0"],
    ["::ffff:0:0", "::ffff:0.0.0.0"],
    ["0:0:0:0:0:ffff:102:304", "::ffff:1.2.3.4"],
    ["2001:db8::1", "2001:db8::1"],
    ["fe80::1%2", null],
    ["[::1]", null],
    ["[2001:db8::1]", null],
  ];
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => {
      expect(parseIpAddr(input)).toBe(expected);
    });
  }

  test("v4 and v6 only parsers", () => {
    expect(parseIpv4Addr("10.0.0.5")).toBe("10.0.0.5");
    expect(parseIpv4Addr("::1")).toBeNull();
    expect(parseIpv6Addr("::1")).toBe("::1");
    expect(parseIpv6Addr("10.0.0.5")).toBeNull();
    expect(isIpv6("::1")).toBe(true);
    expect(isIpv6("10.0.0.5")).toBe(false);
  });
});

describe("SocketAddr", () => {
  const cases: [string, string | null][] = [
    ["1.2.3.4:80", "1.2.3.4:80"],
    ["127.0.0.1:9000", "127.0.0.1:9000"],
    ["1.2.3.4:0", "1.2.3.4:0"],
    ["1.2.3.4:65535", "1.2.3.4:65535"],
    ["1.2.3.4:00000000000000000080", "1.2.3.4:80"],
    ["1.2.3.4:65536", null],
    ["1.2.3.4:", null],
    ["1.2.3.4:+1", null],
    ["1.2.3.4", null],
    [" 1.2.3.4:5", null],
    ["[::1]:9000", "[::1]:9000"],
    ["[::1%3]:80", "[::1%3]:80"],
    ["[::1%0]:80", "[::1]:80"],
    ["[::1%]:80", null],
    ["[::1%4294967296]:1", null],
    ["[::1]:65536", null],
    ["::1:80", null],
    ["[1.2.3.4]:80", null],
    ["[::ffff:1.2.3.4]:80", "[::ffff:1.2.3.4]:80"],
    ["[2001:db8::1]:7443", "[2001:db8::1]:7443"],
    ["[::1]", null],
    ["nope", null],
  ];
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => {
      expect(SocketAddr.parse(input)?.toString() ?? null).toBe(expected);
    });
  }

  test("of, isV6, equals and JSON", () => {
    const v4 = SocketAddr.of("0.0.0.0", 7445);
    expect(v4.toString()).toBe("0.0.0.0:7445");
    expect(v4.isV6()).toBe(false);
    const v6 = SocketAddr.of("::1", 9000);
    expect(v6.toString()).toBe("[::1]:9000");
    expect(v6.isV6()).toBe(true);
    expect(SocketAddr.parse("192.0.2.5:7445")?.equals(SocketAddr.of("192.0.2.5", 7445))).toBe(true);
    expect(SocketAddr.parse("[::1%3]:80")?.equals(SocketAddr.of("::1", 80))).toBe(false);
    expect(JSON.stringify({ a: v6 })).toBe('{"a":"[::1]:9000"}');
  });
});

// 200,000 generated addresses against Rust's std::net (testdata/net/oracle.rs), compared by chunk digest.
// About 2 s alone; the 60 s bound leaves room on a loaded machine.
describe("Rust std::net differential", () => {
  test("every generated input parses and prints as Rust does", () => {
    const inputs = corpus(oracle.seed, oracle.count);
    const rows = inputs.map((text) =>
      [parseIpAddr(text), parseIpv4Addr(text), parseIpv6Addr(text), SocketAddr.parse(text)?.toString() ?? null]
        .map((v) => v ?? "-")
        .join("|"),
    );
    expect(rows.length).toBe(200_000);
    expect(oracle.chunk).toBe(CHUNK);
    const accepted = [0, 1, 2, 3].map((col) => rows.filter((row) => row.split("|")[col] !== "-").length);
    expect({ ip: accepted[0], ipv4: accepted[1], ipv6: accepted[2], socket: accepted[3] }).toEqual(oracle.accepted);
    const digests = chunkDigests(rows);
    const differing = digests.flatMap((digest, i) => (digest === oracle.chunkSha256[i] ? [] : [i]));
    expect(differing).toEqual([]);
  }, 60_000);
});
