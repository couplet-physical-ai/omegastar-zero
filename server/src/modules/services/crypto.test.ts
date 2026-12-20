// The tests also use a value sealed by the Rust code.

import { describe, expect, test } from "bun:test";

import { decodeBase64, decodeBase64UrlNoPad, open, randomHex, seal } from "./crypto.ts";

const enc = (text: string) => new TextEncoder().encode(text);

describe("crypto", () => {
  test("sealed_values_open_only_with_their_key", () => {
    const key = new Uint8Array(32).fill(7);
    const sealed = seal(key, enc("hunter2"));
    expect(Buffer.from(sealed.subarray(12)).equals(Buffer.from("hunter2"))).toBe(false);
    expect(new TextDecoder().decode(open(key, sealed))).toBe("hunter2");
    expect(() => open(new Uint8Array(32).fill(8), sealed)).toThrow();
    expect(() => open(key, sealed.subarray(0, 11))).toThrow();
    expect(Buffer.from(seal(key, enc("hunter2"))).equals(Buffer.from(sealed))).toBe(false);
  });

  test("random_hex_has_the_asked_length_and_varies", () => {
    const one = randomHex(16);
    expect(one.length).toBe(32);
    expect(/^[0-9a-fA-F]+$/.test(one)).toBe(true);
    expect(one).not.toBe(randomHex(16));
  });

  test("a value sealed by the Rust server opens", () => {
    // `Aes256Gcm` (aes-gcm 0.10.3) with key [7; 32] and nonce [3; 12] over "hunter2", nonce prepended;
    // the key as the Rust server stored it in `services.secret_key`.
    const stored = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
    const key = decodeBase64UrlNoPad(stored);
    expect(key).not.toBeNull();
    const sealed = Buffer.from("0303030303030303030303034d8bcd773f5a6c2efd3124376bab55e7fd679629db426e", "hex");
    expect(new TextDecoder().decode(open(key as Uint8Array, sealed))).toBe("hunter2");
    const tampered = Buffer.from(sealed);
    tampered[20] = (tampered[20] ?? 0) ^ 1;
    expect(() => open(key as Uint8Array, tampered)).toThrow();
  });

  test("base64 decoding is as strict as the Rust engines", () => {
    expect(decodeBase64UrlNoPad("BwcH")).toEqual(new Uint8Array([7, 7, 7]));
    expect(decodeBase64UrlNoPad("BwcH=")).toBeNull();
    expect(decodeBase64UrlNoPad("Bw==")).toBeNull();
    expect(decodeBase64UrlNoPad("Bx")).toBeNull();
    expect(decodeBase64UrlNoPad("B")).toBeNull();
    expect(decodeBase64UrlNoPad("-_8")).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(decodeBase64("Bw==")).toEqual(new Uint8Array([7]));
    expect(decodeBase64("Bw")).toBeNull();
    expect(decodeBase64("-_8=")).toBeNull();
  });
});
