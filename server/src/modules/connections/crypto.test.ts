// Port of the `#[cfg(test)] mod tests` of v0.2.5, plus checks that the stored
// format is the one v0.2.5 wrote (RustCrypto `aes-gcm`: nonce || ciphertext || tag, no associated data).

import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { decodeUrlSafeNoPad, decryptSecret, decryptWithKey, encryptSecret, encryptWithKey, KEY_SETTING } from "./crypto.ts";

describe("crypto", () => {
  test("encrypted_values_require_the_original_key_and_nonce", () => {
    const key = new Uint8Array(32).fill(7);
    const ciphertext = encryptWithKey(key, "upstream secret");
    expect(Buffer.from(ciphertext).equals(Buffer.from("upstream secret"))).toBe(false);
    expect(decryptWithKey(key, ciphertext)).toBe("upstream secret");
    expect(() => decryptWithKey(new Uint8Array(32).fill(1), ciphertext)).toThrow(OmzError);
    expect(() => decryptWithKey(key, new Uint8Array(8))).toThrow(OmzError);
  });

  test("stored values use the aes_gcm layout v0_2_5 wrote", () => {
    // GCM spec test case 14: AES-256, zero key, zero nonce, 16 zero bytes of plaintext.
    const stored = Buffer.concat([
      Buffer.alloc(12),
      Buffer.from("cea7403d4d606b6e074ec5d3baf39d18", "hex"),
      Buffer.from("d0d1c8a799996bf0265b98b5d48ab919", "hex"),
    ]);
    expect(decryptWithKey(new Uint8Array(32), stored)).toBe("\0".repeat(16));
    const fresh = encryptWithKey(new Uint8Array(32), "abc");
    expect(fresh.length).toBe(12 + 3 + 16);
  });

  test("a failure answers secret_crypto_failed", () => {
    try {
      decryptWithKey(new Uint8Array(32), new Uint8Array(12));
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(OmzError);
      const omz = error as OmzError;
      expect(omz.status()).toBe(500);
      expect(omz.body()).toEqual({
        error: {
          code: "secret_crypto_failed",
          message: "stored connection secret could not be processed",
          hint: "Check the server settings and retry.",
        },
      });
    }
  });

  test("the key decodes as base64 URL_SAFE_NO_PAD only", () => {
    const key = Buffer.alloc(32, 0xfb);
    const text = key.toString("base64url");
    expect(text.length).toBe(43);
    expect(Buffer.from(decodeUrlSafeNoPad(text) ?? []).equals(key)).toBe(true);
    expect(decodeUrlSafeNoPad(`${text}=`)).toBeNull();
    expect(decodeUrlSafeNoPad(key.toString("base64"))).toBeNull();
    expect(decodeUrlSafeNoPad("AB")).toBeNull();
    expect(Buffer.from(decodeUrlSafeNoPad("AA") ?? []).equals(Buffer.from([0]))).toBe(true);
  });

  test("postgres key is created once and kept as a JSON string", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const stored = await encryptSecret(state, "upstream-private-token");
      expect(await decryptSecret(state, stored)).toBe("upstream-private-token");
      const rows = await state.db().sql.unsafe("SELECT value FROM omz.settings WHERE key = $1", [KEY_SETTING]);
      const value = rows[0]?.["value"];
      expect(typeof value).toBe("string");
      const key = decodeUrlSafeNoPad(value as string);
      expect(key?.length).toBe(32);
      expect(decryptWithKey(key ?? new Uint8Array(), stored)).toBe("upstream-private-token");
      expect(await decryptSecret(state, await encryptSecret(state, "again"))).toBe("again");
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("a concurrent first use stores one key, and every secret opens with it", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const stored = await Promise.all(Array.from({ length: 12 }, (_, i) => encryptSecret(state, `token-${i}`)));
      const rows = await state.db().sql.unsafe("SELECT value FROM omz.settings WHERE key = $1", [KEY_SETTING]);
      expect(rows.length).toBe(1);
      const key = decodeUrlSafeNoPad(rows[0]?.["value"] as string) ?? new Uint8Array();
      expect(stored.map((s) => decryptWithKey(key, s))).toEqual(Array.from({ length: 12 }, (_, i) => `token-${i}`));
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
