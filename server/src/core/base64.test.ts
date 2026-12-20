import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Base64Error, decodeBase64, decodeBase64Pem, decodeBase64UrlNoPad } from "./base64.ts";

// Oracle answers from Rust base64 0.22.1 STANDARD and URL_SAFE_NO_PAD, plus rustls-pki-types 1.16.0 PEM decoding.
// Cases include selected edges and generated canonical, mutated, and random inputs in testdata/base64/oracle.json.
const oracle = JSON.parse(readFileSync(new URL("./testdata/base64/oracle.json", import.meta.url), "utf8")) as {
  cases: Record<"std" | "url" | "pem", [string, string | null][]>;
};

function answer(decode: (input: string) => Uint8Array, input: string): string | null {
  try {
    return Buffer.from(decode(input)).toString("hex");
  } catch (error) {
    expect(error).toBeInstanceOf(Base64Error);
    return null;
  }
}

describe("decoders equal the Rust engines", () => {
  for (const [engine, decode] of [
    ["std", decodeBase64],
    ["url", decodeBase64UrlNoPad],
    ["pem", decodeBase64Pem],
  ] as const) {
    test(engine, () => {
      const cases = oracle.cases[engine];
      expect(cases.length).toBeGreaterThan(1000);
      const misses = cases.filter(([input, want]) => answer(decode, input) !== want);
      expect(misses).toEqual([]);
    });
  }
});

test("STANDARD wants padding and a canonical last symbol", () => {
  expect(Buffer.from(decodeBase64("Zm9vYg==")).toString()).toBe("foob");
  expect(() => decodeBase64("Zm9vYg")).toThrow(Base64Error);
  expect(() => decodeBase64("Zm9vYh==")).toThrow(Base64Error);
  expect(() => decodeBase64("Zm9v YmFy")).toThrow(Base64Error);
  expect(() => decodeBase64("-_8=")).toThrow(Base64Error);
});

test("URL_SAFE_NO_PAD refuses padding and the standard alphabet", () => {
  expect(Buffer.from(decodeBase64UrlNoPad("-_8")).toString("hex")).toBe("fbff");
  expect(() => decodeBase64UrlNoPad("-_8=")).toThrow(Base64Error);
  expect(() => decodeBase64UrlNoPad("+/8")).toThrow(Base64Error);
  expect(() => decodeBase64UrlNoPad("Q")).toThrow(Base64Error);
});

test("bytes in, one character per byte", () => {
  const enc = new TextEncoder();
  expect(Buffer.from(decodeBase64(enc.encode("aGk="))).toString()).toBe("hi");
  expect(Buffer.from(decodeBase64UrlNoPad(enc.encode("aGk"))).toString()).toBe("hi");
  expect(() => decodeBase64(Uint8Array.of(0x61, 0x47, 0x6b, 0xbd))).toThrow(Base64Error);
  const view = enc.encode("xxaGk=").subarray(2);
  expect(Buffer.from(decodeBase64(view)).toString()).toBe("hi");
});

test("PEM bodies skip whitespace, vertical tab included", () => {
  expect(Buffer.from(decodeBase64Pem("Zm9v\nYmFy\r\n")).toString()).toBe("foobar");
  expect(Buffer.from(decodeBase64Pem("Zm9v\u000b")).toString()).toBe("foo");
});
