import { describe, expect, it } from "vitest";

import {
  CryptoError,
  type Kdf,
  SymmetricKey,
  decrypt,
  decryptText,
  deriveMasterKey,
  encrypt,
  encryptText,
  fromBase64,
  generateKeyPair,
  hkdfExpand,
  masterPasswordHash,
  pbkdf2,
  rsaDecrypt,
  rsaEncrypt,
  stretchMasterKey,
  toBase64,
  utf8,
} from "./crypto";
import vectors from "./fixtures/vectors.json";

const key64 = SymmetricKey.fromBytes(fromBase64(vectors.encString.key));

describe("key derivation matches Bitwarden's known answers", () => {
  it.each(vectors.pbkdf2)("PBKDF2-SHA256 of $password", async ({ password, salt, iterations, key }) => {
    expect(toBase64(await pbkdf2(utf8(password), utf8(salt), iterations))).toBe(key);
  });

  it.each(vectors.hkdfExpand)("HKDF-Expand to $length bytes", async ({ prk, info, length, okm }) => {
    expect(toBase64(await hkdfExpand(fromBase64(prk), info, length))).toBe(okm);
  });

  it("refuses a pseudo-random key shorter than 32 bytes", async () => {
    await expect(hkdfExpand(fromBase64(vectors.hkdfShortPrk), "info", 32)).rejects.toThrow(CryptoError);
  });

  it.each(vectors.masterKey)("master key with $kdf.type", async ({ password, salt, kdf, key }) => {
    expect(toBase64(await deriveMasterKey(password, salt, kdf as Kdf))).toBe(key);
  });

  it("stretches the master key into enc and mac halves", async () => {
    const stretched = await stretchMasterKey(fromBase64(vectors.stretch.masterKey));
    expect([toBase64(stretched.enc), toBase64(stretched.mac)]).toEqual([vectors.stretch.enc, vectors.stretch.mac]);
  });

  it.each(vectors.masterPasswordHash)("password hash for salt '$salt' ($kdf.type)", async ({ password, salt, kdf, hash }) => {
    const masterKey = await deriveMasterKey(password, salt, kdf as Kdf);
    expect(await masterPasswordHash(masterKey, password)).toBe(hash);
  });
});

describe("EncString type 2", () => {
  it("decrypts the SDK test vector", async () => {
    expect(await decryptText(vectors.encString.value, key64)).toBe(vectors.encString.plaintext);
  });

  it("encrypts deterministically for a fixed IV", async () => {
    const value = await encrypt(utf8(vectors.encString.fixedPlaintext), key64, fromBase64(vectors.encString.fixedIv));
    const [iv, data] = value.slice(2).split("|");
    expect(value.startsWith("2.")).toBe(true);
    expect([iv, data]).toEqual([vectors.encString.fixedIv, vectors.encString.fixedCiphertext]);
  });

  it("round-trips text, including empty and long values", async () => {
    const key = SymmetricKey.generate();
    for (const text of ["", "hunter2", "ü 😀 ".repeat(500)]) {
      expect(await decryptText(await encryptText(text, key), key)).toBe(text);
    }
  });

  it("rejects a tampered MAC, a wrong key and other types", async () => {
    const [head, data, mac] = vectors.encString.value.split("|");
    const flipped = toBase64(fromBase64(mac ?? "").map((byte, i) => (i === 0 ? byte ^ 1 : byte)));
    await expect(decrypt(`${head}|${data}|${flipped}`, key64)).rejects.toThrow(/MAC/);
    await expect(decrypt(vectors.encString.value, SymmetricKey.generate())).rejects.toThrow(/MAC/);
    await expect(decrypt(`0.${data}|${mac}`, key64)).rejects.toThrow(/type 0/);
    await expect(decrypt(`2.${data}`, key64)).rejects.toThrow(/malformed/);
    await expect(decrypt("plain text", key64)).rejects.toThrow(/not an EncString/);
  });
});

describe("symmetric keys", () => {
  it("splits 64 bytes into enc and mac and joins them back", () => {
    const bytes = fromBase64(vectors.encString.key);
    const key = SymmetricKey.fromBytes(bytes);
    expect(Array.from(key.enc)).toEqual(Array.from(bytes.slice(0, 32)));
    expect(Array.from(key.mac)).toEqual(Array.from(bytes.slice(32)));
    expect(toBase64(key.bytes())).toBe(vectors.encString.key);
  });

  it("refuses other sizes", () => {
    expect(() => SymmetricKey.fromBytes(new Uint8Array(32))).toThrow(CryptoError);
    expect(() => new SymmetricKey(new Uint8Array(32), new Uint8Array(16))).toThrow(CryptoError);
  });
});

describe("RSA key wrapping", () => {
  const privateKey = fromBase64(vectors.rsa.privateKey);

  it.each([
    ["3", vectors.rsa.type3],
    ["4", vectors.rsa.type4],
    ["6", vectors.rsa.type6],
  ])("decrypts the SDK's type %s vector", async (_type, value) => {
    expect(toBase64(await rsaDecrypt(value, privateKey))).toBe(vectors.rsa.plaintext);
  });

  it("wraps an organization key for a fresh key pair", async () => {
    const pair = await generateKeyPair();
    const orgKey = SymmetricKey.generate();
    const wrapped = await rsaEncrypt(orgKey.bytes(), pair.publicKey);
    expect(wrapped.startsWith("4.")).toBe(true);
    expect(toBase64(await rsaDecrypt(wrapped, pair.privateKey))).toBe(toBase64(orgKey.bytes()));
    await expect(rsaDecrypt(wrapped.replace(/^4\./, "2."), pair.privateKey)).rejects.toThrow(CryptoError);
  });
});
