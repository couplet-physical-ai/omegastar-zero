import { expect, test } from "bun:test";

import { decodeKey, encodeKey, open, seal, sealWith } from "./crypto.ts";

const text = (s: string) => new TextEncoder().encode(s);

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

test("sealed secrets open only with their key", () => {
  const key = new Uint8Array(32).fill(3);
  const secret = text("3f1c-secret");
  const sealed = seal(key, secret);
  expect(contains(sealed, secret)).toBe(false);
  expect(open(key, sealed)).toEqual(secret);
  expect(seal(key, secret)).not.toEqual(sealed);
  expect(() => open(new Uint8Array(32).fill(4), sealed)).toThrow();
  expect(() => open(key, sealed.subarray(0, 8))).toThrow();
});

// Written by the Rust server (aes-gcm 0.10, key 0..32, nonce [7; 12]): nonce || ciphertext || tag.
const RUST_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const RUST_SEALED = "0707070707070707070707073c0c973f427cb297b4f8672e73cfb014c739a96a766bb1184cf952";

test("secrets sealed by the Rust server open, and sealing matches it byte for byte", () => {
  const key = decodeKey(RUST_KEY);
  expect(Array.from(key)).toEqual(Array.from({ length: 32 }, (_, i) => i));
  expect(encodeKey(key)).toBe(RUST_KEY);
  const stored = new Uint8Array(Buffer.from(RUST_SEALED, "hex"));
  expect(new TextDecoder().decode(open(key, stored))).toBe("3f1c-secret");
  const again = sealWith(key, new Uint8Array(12).fill(7), text("3f1c-secret"));
  expect(Buffer.from(again).toString("hex")).toBe(RUST_SEALED);
});

test("the stored key reads as strictly as URL_SAFE_NO_PAD", () => {
  expect(() => decodeKey("AAA=")).toThrow();
  expect(() => decodeKey("AB")).toThrow();
  expect(() => decodeKey("AA+/")).toThrow();
  expect(Array.from(decodeKey("AA"))).toEqual([0]);
  // The built-in decoder skips ASCII white space and reads `+`/`/` in the standard alphabet; the crate refused both.
  expect(() => decodeKey("AA AA")).toThrow();
  expect(() => decodeKey("AAAA\n")).toThrow();
  expect(() => decodeKey("AA/A")).toThrow();
  expect(() => decodeKey("AAAAA")).toThrow();
  expect(() => decodeKey("AAA")).not.toThrow();
  expect(() => decodeKey("AAB")).toThrow();
  expect(decodeKey("")).toEqual(new Uint8Array(0));
  expect(Array.from(decodeKey("-_8"))).toEqual([0xfb, 0xff]);
});
