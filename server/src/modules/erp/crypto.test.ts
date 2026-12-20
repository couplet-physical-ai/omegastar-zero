import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import {
  b64Encode,
  b64UrlNoPadEncode,
  decodeKey,
  open,
  random,
  seal,
  signed,
  token,
} from "./crypto.ts";
import { decodeBase64, decodeBase64UrlNoPad } from "../../core/index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("crypto", () => {
  test("sealed values round trip and reject tampering", () => {
    const key = new Uint8Array(32).fill(7);
    const first = seal(key, bytes("key:secret"));
    const second = seal(key, bytes("key:secret"));
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
    expect(new TextDecoder().decode(open(key, first))).toBe("key:secret");
    const tampered = new Uint8Array(first);
    tampered[14] = (tampered[14] ?? 0) ^ 1;
    expect(() => open(key, tampered)).toThrow();
    expect(() => open(new Uint8Array(32).fill(8), first)).toThrow();
    expect(() => open(key, first.subarray(0, 11))).toThrow();
  });

  test("keys must be 32 bytes of base64", () => {
    expect([...decodeKey(b64Encode(new Uint8Array(32).fill(3)))]).toEqual(Array.from({ length: 32 }, () => 3));
    expect(() => decodeKey(b64Encode(new Uint8Array(31).fill(3)))).toThrow();
    expect(() => decodeKey("***")).toThrow();
  });

  test("tokens are random and url safe", () => {
    const [one, two] = [token(), token()];
    expect(one).not.toBe(two);
    expect(one.length).toBe(43);
    expect(/^[A-Za-z0-9_-]+$/.test(one)).toBe(true);
    expect(Buffer.from(random(16)).equals(Buffer.from(random(16)))).toBe(false);
  });

  test("webhook signatures are checked", () => {
    const body = bytes('{"event": "erp.bill.submitted"}');
    const good = createHmac("sha256", "s3cret").update(body).digest("base64");
    expect(signed("s3cret", body, good)).toBe(true);
    expect(signed("s3cret", body, ` ${good}\n`)).toBe(true);
    expect(signed("other", body, good)).toBe(false);
    expect(signed("s3cret", bytes("{}"), good)).toBe(false);
    expect(signed("s3cret", body, "not base64!")).toBe(false);
    expect(signed("s3cret", body, "")).toBe(false);
  });

  // Not a Rust test: a secret sealed by the Rust server (ring AES-256-GCM, nonce || ciphertext || tag, stored as
  // STANDARD base64 under a STANDARD base64 key) still opens.
  test("values sealed by the Rust server still open", () => {
    const key = decodeKey("AQgPFh0kKzI5QEdOVVxjanF4f4aNlJuiqbC3vsXM09o=");
    const sealed = decodeBase64("oKGio6SlpqeoqaqrOhqeqtTheN9z3eKB2zfE6q8wmXV+NZOny58=");
    expect(new TextDecoder().decode(open(key, sealed))).toBe("key:secret");
    expect(new TextDecoder().decode(decodeBase64UrlNoPad("eyJvIjo1MH0"))).toBe('{"o":50}');
  });

  // Not a Rust test: the built-in decoders accept and refuse what the base64 crate's engines did
  // (accept/reject table recorded from base64 0.22.1).
  test("base64 is read as strictly as the base64 crate does", () => {
    const standard: Array<[string, number[] | null]> = [
      ["", []],
      ["AAE=", [0, 1]],
      ["AQ==", [1]],
      ["AAE", null],
      ["AAF=", null],
      ["A", null],
      ["***", null],
      ["AA==AA==", null],
      ["AAAA=", null],
      ["-_8=", null],
      ["AA E=", null],
      ["AAE=\n", null],
      ["AAE==", null],
      ["=", null],
    ];
    for (const [text, want] of standard) {
      if (want === null) expect(() => decodeBase64(text)).toThrow();
      else expect([...decodeBase64(text)]).toEqual(want);
    }
    const urlSafe: Array<[string, number[] | null]> = [
      ["", []],
      ["-_8", [251, 255]],
      ["AA", [0]],
      ["AAA", [0, 0]],
      ["AAAA", [0, 0, 0]],
      ["-_8=", null],
      ["+/8", null],
      ["-_9", null],
      ["A", null],
      ["AAAAA", null],
      ["AB", null],
      ["AAB", null],
      [" -_8", null],
      ["-_8\n", null],
    ];
    for (const [text, want] of urlSafe) {
      if (want === null) expect(() => decodeBase64UrlNoPad(text)).toThrow();
      else expect([...decodeBase64UrlNoPad(text)]).toEqual(want);
    }
    expect(b64UrlNoPadEncode(new Uint8Array([251, 255]))).toBe("-_8");
    const sample = random(40);
    expect([...decodeBase64(b64Encode(sample))]).toEqual([...sample]);
    expect([...decodeBase64UrlNoPad(b64UrlNoPadEncode(sample))]).toEqual([...sample]);
  });
});
