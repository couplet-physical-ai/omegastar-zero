import { describe, expect, test } from "bun:test";

import { decodeBase64UrlNoPad } from "../../core/index.ts";
import { ProfileError } from "./errors.ts";
import { PairingCode } from "./pairing.ts";

function code(json: string): string {
  return `OMZ1-${Buffer.from(json, "utf8").toString("base64url")}`;
}

function errorOf(text: string): ProfileError {
  try {
    PairingCode.parse(text);
  } catch (error) {
    if (error instanceof ProfileError) return error;
    throw error;
  }
  throw new Error(`${text} parsed`);
}

describe("pairing", () => {
  test("decodes_the_contract_example", () => {
    const text = code('{"v":1,"h":["203.0.113.7","10.0.0.5"],"p":7443,"t":"dG9rZW4","f":"ab12"}');
    const decoded = PairingCode.parse(`  ${text}\n`);
    expect(decoded.version).toBe(1);
    expect(decoded.hosts).toEqual(["203.0.113.7", "10.0.0.5"]);
    expect(decoded.port).toBe(7443);
    expect(decoded.token).toBe("dG9rZW4");
    expect(decoded.fingerprint).toBe("ab12");
    expect(decoded.urls()).toEqual(["https://203.0.113.7:7443", "https://10.0.0.5:7443"]);
    expect(PairingCode.parse(decoded.encode())).toEqual(decoded);
  });

  test("ipv6_hosts_get_brackets", () => {
    const decoded = PairingCode.parse(code('{"v":1,"h":["2001:db8::1"],"p":9,"t":"x","f":"y"}'));
    expect(decoded.urls()).toEqual(["https://[2001:db8::1]:9"]);
  });

  test("rejects_bad_codes", () => {
    const cases: [string, (error: ProfileError) => boolean][] = [
      ["OMZ2-abc", (e) => e.kind === "pairing_prefix"],
      ["OMZ1-***", (e) => e.kind === "pairing_base64"],
      [code("[1,2]"), (e) => e.kind === "pairing_json"],
      [code('{"v":2,"h":["a"],"p":1,"t":"x","f":"y"}'), (e) => e.kind === "pairing_version" && e.version === 2],
      [code('{"v":1,"h":[],"p":1,"t":"x","f":"y"}'), (e) => e.kind === "pairing_no_hosts"],
    ];
    for (const [text, expected] of cases) {
      const error = errorOf(text);
      expect(expected(error)).toBe(true);
    }
  });
});

// Captured Rust results for `PairingCode::from_str` (base64 0.22 `URL_SAFE_NO_PAD`, serde_json 1.0.157).
// Each input maps to a decoded code with `urls()` and `encode()`, or to an error variant.
type Decoded = { version: number; hosts: string[]; port: number; token: string; fingerprint: string; urls: string[]; encode: string };
const GOLDEN: [string, Decoded | string][] = [
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsInoiOiJcdWQ4MDAifQ", {"version": 1, "hosts": ["a"], "port": 1, "token": "x", "fingerprint": "y", "urls": ["https://a:1"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSJ9"}],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6Ilx1ZDgwMCIsImYiOiJ5In0", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsIlx1ZDgwMCI6MX0", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsInoiOlsiXHVkODAwIix7Ilx1ZGMwMCI6Mn1dfQ", {"version": 1, "hosts": ["a"], "port": 1, "token": "x", "fingerprint": "y", "urls": ["https://a:1"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSJ9"}],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsInoiOiJhCWIifQ", "pairing_json"],
  ["OMZ1-WzEsWyJhIl0sNzQ0MywieCIsInkiXQ", {"version": 1, "hosts": ["a"], "port": 7443, "token": "x", "fingerprint": "y", "urls": ["https://a:7443"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6NzQ0MywidCI6IngiLCJmIjoieSJ9"}],
  ["OMZ1-WzEsWyJhIl0sNzQ0MywieCIsInkiLDVd", "pairing_json"],
  ["OMZ1-WzEsWyJhIl0sNzQ0MywieCJd", "pairing_json"],
  ["OMZ1-eyJ2IjoxLjAsImgiOlsiYSJdLCJwIjoxLCJ0IjoieCIsImYiOiJ5In0", "pairing_json"],
  ["OMZ1-eyJ2IjotMCwiaCI6WyJhIl0sInAiOjEsInQiOiJ4IiwiZiI6InkifQ", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSJ9", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6NjU1MzYsInQiOiJ4IiwiZiI6InkifQ", "pairing_json"],
  ["OMZ1-eyJ2Ijo0Mjk0OTY3Mjk1LCJoIjpbImEiXSwicCI6MCwidCI6IngiLCJmIjoieSJ9", "pairing_version"],
  ["OMZ1-eyJ2Ijo0Mjk0OTY3Mjk2LCJoIjpbImEiXSwicCI6MCwidCI6IngiLCJmIjoieSJ9", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsInoiOjFlOTk5fQ", {"version": 1, "hosts": ["a"], "port": 1, "token": "x", "fingerprint": "y", "urls": ["https://a:1"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSJ9"}],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngiLCJmIjoieSIsInoiOjAxfQ", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MCwidCI6IngiLCJmIjoieSJ9eA", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IngifQ", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiLDJdLCJwIjoxLCJ0IjoieCIsImYiOiJ5In0", "pairing_json"],
  ["OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6Ilx1MDBlOVx1ZDgzZFx1ZGUwMCIsImYiOiJ5In0", {"version": 1, "hosts": ["a"], "port": 1, "token": "\u00e9\ud83d\ude00", "fingerprint": "y", "urls": ["https://a:1"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbImEiXSwicCI6MSwidCI6IsOp8J-YgCIsImYiOiJ5In0"}],
  ["OMZ1-eyJ2IjoyLCJoIjpbXSwicCI6MSwidCI6IngiLCJmIjoieSJ9", "pairing_version"],
  ["OMZ1-IHsidiI6MSwiaCI6WyIyMDAxOmRiODo6MSIsImgiXSwicCI6NDQzLCJ0IjoieCIsImYiOiJ5In0g", {"version": 1, "hosts": ["2001:db8::1", "h"], "port": 443, "token": "x", "fingerprint": "y", "urls": ["https://[2001:db8::1]:443", "https://h:443"], "encode": "OMZ1-eyJ2IjoxLCJoIjpbIjIwMDE6ZGI4OjoxIiwiaCJdLCJwIjo0NDMsInQiOiJ4IiwiZiI6InkifQ"}],
  ["OMZ1-eyJ2IjoxfQ=", "pairing_base64"],
  ["OMZ1-eyJ2IjoxfR", "pairing_base64"],
  ["OMZ1-a", "pairing_base64"],
  ["OMZ1-", "pairing_json"],
  ["omz1-abc", "pairing_prefix"],
  ["OMZ1-ab+c", "pairing_base64"],
  ["OMZ1-ab c", "pairing_base64"],
  // EDGE (`String.prototype.trim`): Rust's `str::trim` dropped U+0085 (pairing_json) and kept U+FEFF (pairing_prefix).
  ["\u0085OMZ1-abc\u0085", "pairing_prefix"],
  ["\ufeffOMZ1-abc", "pairing_json"],
  ["\u3000OMZ1-eyJ2IjoyLCJoIjpbXSwicCI6MSwidCI6IngiLCJmIjoieSJ9\n", "pairing_version"],
];

describe("pairing strictness", () => {
  test("decodes_and_rejects_as_the_rust_crate_does", () => {
    for (const [text, expected] of GOLDEN) {
      if (typeof expected === "string") {
        expect([text, errorOf(text).kind]).toEqual([text, expected]);
        continue;
      }
      const decoded = PairingCode.parse(text);
      expect({
        version: decoded.version,
        hosts: decoded.hosts,
        port: decoded.port,
        token: decoded.token,
        fingerprint: decoded.fingerprint,
        urls: decoded.urls(),
        encode: decoded.encode(),
      }).toEqual(expected);
    }
  });

  test("error_messages_are_the_rust_display", () => {
    expect(errorOf("x").message).toBe("a pairing code starts with OMZ1-");
    expect(errorOf("OMZ1-*").message).toBe("the pairing code is not valid base64url");
    expect(errorOf(code("{}")).message).toBe("the pairing code does not hold the expected JSON");
    expect(errorOf(code('{"v":7,"h":["a"],"p":1,"t":"x","f":"y"}')).message).toBe(
      "pairing code version 7 is not supported; update omzero",
    );
    expect(errorOf(code('{"v":1,"h":[],"p":1,"t":"x","f":"y"}')).message).toBe("the pairing code lists no server address");
  });

  test("base64_and_trim_follow_rust", () => {
    expect(Buffer.from(decodeBase64UrlNoPad("aGk")).toString()).toBe("hi");
    expect(() => decodeBase64UrlNoPad("aGl")).toThrow();
    expect(() => decodeBase64UrlNoPad("aGk=")).toThrow();
    // Pasted codes are trimmed with `String.prototype.trim` (EDGE: Rust's `str::trim` also dropped U+0085 and kept U+FEFF).
    const valid = code('{"v":1,"h":["a"],"p":1,"t":"x","f":"y"}');
    expect(PairingCode.parse(`\u3000 ${valid}\n`).hosts).toEqual(["a"]);
    expect(PairingCode.parse(`\ufeff${valid}`).hosts).toEqual(["a"]);
  });

  test("encode_writes_the_fields_in_struct_order", () => {
    const encoded = new PairingCode({ version: 1, hosts: ["a", "b"], port: 7443, token: "t\"", fingerprint: "f" }).encode();
    expect(Buffer.from(encoded.slice("OMZ1-".length), "base64url").toString()).toBe(
      '{"v":1,"h":["a","b"],"p":7443,"t":"t\\"","f":"f"}',
    );
    expect(encoded).not.toContain("=");
  });
});

const NEST = `${"[".repeat(200)}${"]".repeat(200)}`;
const hex = (text: string) => Buffer.from(text, "hex");

// Captured Rust results for `serde_json::from_slice::<PairingCode>` (serde_json 1.0.157).
// Each payload maps to decoded `[v, h, p, t, f]` values or to the error kind.
// `pairing_json` means serde_json rejected the payload; its cause text is not asserted.
// serde_json accepts a 200-deep array and invalid UTF-8 when both occur inside an ignored field.
const JSON_TABLE: [string | Buffer, { ok: [number, string[], number, string, string] } | string][] = [
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", { ok: [1,["a"],1,"x","y"] }],
  ["{}", "pairing_json"],
  ["[]", "pairing_json"],
  ["[1,[\"a\"],7443,\"x\",\"y\"]", { ok: [1,["a"],7443,"x","y"] }],
  ["[1,[\"a\"],7443,\"x\",\"y\",5]", "pairing_json"],
  ["[1,[\"a\"],7443,\"x\"]", "pairing_json"],
  ["\"str\"", "pairing_json"],
  ["null", "pairing_json"],
  ["", "pairing_json"],
  ["{\"v\":1.0,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":-0,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":-1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":4294967296,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":4294967295,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_version"],
  ["{\"v\":18446744073709551616,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1e999,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":\"1\",\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":null,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":65536,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":65535,\"t\":\"x\",\"f\":\"y\"}", { ok: [1,["a"],65535,"x","y"] }],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":-1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1.5,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":true,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":\"a\",\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\",2],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\",null],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":{},\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"\\ud800\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"\\ud800\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"\\udc00\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"\\u00zz\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"a\tb\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":1,\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":[]}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\"}", "pairing_json"],
  ["{\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":\"x\",\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":\"\\ud800\"}", { ok: [1,["a"],1,"x","y"] }],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":1e999}", { ok: [1,["a"],1,"x","y"] }],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":01}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":" + NEST + "}", { ok: [1,["a"],1,"x","y"] }],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":{\"\\ud800\":1}}", { ok: [1,["a"],1,"x","y"] }],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"\\ud800\":1}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"} x", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"},", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"", "pairing_json"],
  [hex("efbbbf7b2276223a312c2268223a5b2261225d2c2270223a312c2274223a2278222c2266223a2279227d"), "pairing_json"],
  [hex("7b2276223a312c2268223a5b2261225d2c2270223a312c2274223a22ff222c2266223a2279227d"), "pairing_json"],
  [hex("7b2276223a312c2268223a5b2261225d2c2270223a312c2274223a2278222c2266223a2279222c227a223a22ff227d"), { ok: [1,["a"],1,"x","y"] }],
  [hex("7b2276223a312c2268223a5b22c3225d2c2270223a312c2274223a2278222c2266223a2279227d"), "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":tru}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":nul}", "pairing_json"],
  ["{\n\"v\":1,\n\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"z\":[1,}", "pairing_json"],
  ["{\"v\":2,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\"} x", "pairing_json"],
  ["{\"v\":2,\"h\":[],\"p\":1,\"t\":\"x\",\"f\":\"y\"}", "pairing_version"],
  ["{\"v\":2,\"h\":[\"a\"],\"p\":1,\"t\":\"x\"}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"x\",\"f\":\"y\",\"v\":2}", "pairing_json"],
  ["{\"v\":1 \"h\":[\"a\"]}", "pairing_json"],
  ["{v:1}", "pairing_json"],
  ["{\"v\":1,\"h\":[\"a\"],\"p\":1,\"t\":\"\\u00e9\\ud83d\\ude00\",\"f\":\"y\"}", { ok: [1,["a"],1,"é😀","y"] }],
  ["[1,[\"a\"],7443,\"x\",\"y\",]", "pairing_json"],
];

test("json_reads_as_serde_json", () => {
  for (const [payload, expected] of JSON_TABLE) {
    const text = `OMZ1-${Buffer.from(payload).toString("base64url")}`;
    let got: unknown;
    try {
      const c = PairingCode.parse(text);
      got = { ok: [c.version, c.hosts, c.port, c.token, c.fingerprint] };
    } catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      got = error.kind;
    }
    expect({ payload: String(payload), got }).toEqual({ payload: String(payload), got: expected });
  }
});
