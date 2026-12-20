import { describe, expect, test } from "bun:test";

import { decodeKey, decryptWithKey, encryptWithKey, randomBytesChecked } from "./crypto.ts";

const encode = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("crypto", () => {
  test("server_key_encoding_accepts_exactly_32_bytes", () => {
    const encoded = encode(new Uint8Array(32).fill(9));
    expect(decodeKey(encoded)).toEqual(new Uint8Array(32).fill(9));
    expect(() => decodeKey("not base64")).toThrow();
    expect(() => decodeKey(encode(new Uint8Array(31).fill(9)))).toThrow();
  });

  test("encrypted_credentials_round_trip_and_reject_tampering", () => {
    const key = new Uint8Array(32).fill(12);
    const encrypted = encryptWithKey(key, text("personal Zulip key"));
    const separatelyEncrypted = encryptWithKey(key, text("personal Zulip key"));
    expect(encrypted).not.toEqual(separatelyEncrypted);
    expect(encrypted).not.toEqual(text("personal Zulip key"));
    expect(decryptWithKey(key, encrypted)).toEqual(text("personal Zulip key"));
    const tampered = new Uint8Array(encrypted);
    tampered[12] = (tampered[12] ?? 0) ^ 1;
    expect(() => decryptWithKey(key, tampered)).toThrow();
  });

  // Not in the Rust suite: a credential sealed as `aes-gcm` 0.10 stores it (nonce || ciphertext || tag,
  // key [12; 32], nonce 1..=12), computed with an independent AES-GCM implementation.
  test("decrypts_a_stored_v0_2_5_credential", () => {
    const key = new Uint8Array(32).fill(12);
    const stored = Buffer.from("AQIDBAUGBwgJCgsMb6MPEu9k+M0ayzeDdd49KlA8DX3YVu2coDtGoDW+E/EG5g==", "base64");
    expect(new TextDecoder().decode(decryptWithKey(key, new Uint8Array(stored)))).toBe("personal Zulip key");
    expect(() => decryptWithKey(key, new Uint8Array(stored.subarray(0, 11)))).toThrow();
    expect(() => decryptWithKey(key, new Uint8Array(stored.subarray(0, 27)))).toThrow();
  });

  test("random_bytes_are_independently_generated", () => {
    const first = randomBytesChecked(32);
    const second = randomBytesChecked(32);
    expect(first).not.toEqual(second);
  });
});
