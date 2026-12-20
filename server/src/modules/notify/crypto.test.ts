// Checks the crypto helpers and the sealed format written in v0.2.5.

import { describe, expect, test } from "bun:test";

import { jsonParam, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { fromBase64, open, openWith, random, seal, sealWith } from "./crypto.ts";

describe("crypto", () => {
  test("random_bytes_differ_each_time", () => {
    const [first, second] = [random(32), random(32)];
    expect(first.length).toBe(32);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
  });

  // Beyond the Rust inline tests: the layout and base64 the `aes-gcm` and `base64` crates used.

  test("sealed_values_are_nonce_ciphertext_and_tag", () => {
    // AES-256-GCM test case 14 of the GCM specification: zero key, zero nonce, 16 zero bytes.
    const key = new Uint8Array(32);
    const nonce = new Uint8Array(12);
    const sealed = sealWith(key, nonce, new Uint8Array(16));
    expect(Buffer.from(sealed).toString("hex")).toBe(
      `${"00".repeat(12)}cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919`,
    );
    expect(Buffer.from(openWith(key, sealed)).toString("hex")).toBe("00".repeat(16));
    const tampered = Uint8Array.from(sealed);
    tampered[20] = (tampered[20] as number) ^ 1;
    expect(() => openWith(key, tampered)).toThrow("the stored push key cannot be read or written");
    expect(() => openWith(key, sealed.subarray(0, 27))).toThrow("the stored push key cannot be read or written");
    const other = random(32);
    const roundTrip = sealWith(other, random(12), new TextEncoder().encode("-----BEGIN PRIVATE KEY-----"));
    expect(new TextDecoder().decode(openWith(other, roundTrip))).toBe("-----BEGIN PRIVATE KEY-----");
  });

  test("base64_is_as_strict_as_the_standard_engine", () => {
    expect(Buffer.from(fromBase64("") ?? [0]).length).toBe(0);
    expect(Buffer.from(fromBase64("QUJD") ?? []).toString()).toBe("ABC");
    expect(Buffer.from(fromBase64("QUI=") ?? []).toString()).toBe("AB");
    expect(Buffer.from(fromBase64("QQ==") ?? []).toString()).toBe("A");
    expect(Buffer.from(fromBase64("+/+/") ?? []).toString("hex")).toBe("fbffbf");
    for (const bad of ["QUI", "QQ", "Q===", "QUJD=", "QU=I", "QR==", "QUJ=", "QU JD", "QUJD\n", "-_-_", "QQ==QQ=="]) {
      expect(fromBase64(bad)).toBeNull();
    }
  });

  test("the_server_key_is_made_once_and_opens_what_v0_2_5_sealed", async () => {
    const temp = await TempDb.create();
    if (temp === null) {
      return;
    }
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const pool = state.db().sql;
      // A server key and a sealed value as the Rust server stored them.
      const key = random(32);
      await pool.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2)", [
        "notify.encryption_key",
        jsonParam(pool, Buffer.from(key).toString("base64")),
      ]);
      const old = Buffer.from(sealWith(key, random(12), new TextEncoder().encode("p8 text"))).toString("base64");
      expect(new TextDecoder().decode(await open(pool, old))).toBe("p8 text");
      const sealed = await seal(pool, new TextEncoder().encode("another"));
      expect(new TextDecoder().decode(openWith(key, fromBase64(sealed) ?? new Uint8Array()))).toBe("another");
      expect(await settings.get(pool, "notify.encryption_key")).toBe(Buffer.from(key).toString("base64"));
      for (const bad of ["", "not base64", Buffer.from("short").toString("base64")]) {
        await expect(open(pool, bad)).rejects.toThrow("the stored push key cannot be read or written");
      }
      // Without a key, the first use makes one: base64 of 32 bytes, as a JSON string.
      await pool.unsafe("DELETE FROM omz.settings WHERE key = $1", ["notify.encryption_key"]);
      const fresh = await seal(pool, new TextEncoder().encode("x"));
      const made = await settings.get<string>(pool, "notify.encryption_key");
      expect(fromBase64(made ?? "")?.length).toBe(32);
      expect(new TextDecoder().decode(await open(pool, fresh))).toBe("x");
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
