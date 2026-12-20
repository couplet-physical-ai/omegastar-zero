// AES-256-GCM for the ERP secrets kept in the database, the HMAC check of ERP webhooks and random tokens.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { type AppState, decodeBase64, OmzError, jsonParam, logger, settings, string } from "../../core/index.ts";

const log = logger("omz_erp::crypto");

const KEY_SETTING = "erp.encryption_key";
/// The nonce length of AES-256-GCM.
export const NONCE_LEN = 12;
const TAG_LEN = 16;

export async function encrypt(state: AppState, plaintext: Uint8Array): Promise<Uint8Array> {
  return seal(await serverKey(state), plaintext);
}

export async function decrypt(state: AppState, encrypted: Uint8Array): Promise<Uint8Array> {
  return open(await serverKey(state), encrypted);
}

async function serverKey(state: AppState): Promise<Uint8Array> {
  const pool = state.db().pool();
  const stored = await settings.get(pool, KEY_SETTING, asText);
  if (stored !== undefined) {
    return decodeKey(stored);
  }
  try {
    await pool.unsafe(
      "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
      [KEY_SETTING, jsonParam(pool, b64Encode(random(32)))],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  const encoded = await settings.get(pool, KEY_SETTING, asText);
  if (encoded === undefined) {
    throw failure("the encryption key was not stored");
  }
  return decodeKey(encoded);
}

// The stored key: `settings::get::<String>`.
const asText = string();

export function decodeKey(encoded: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(encoded);
  } catch (error) {
    throw failedWith("the encryption key is not base64", error);
  }
  if (bytes.length !== 32) {
    throw failure(`the encryption key is ${bytes.length} bytes, not 32`);
  }
  return bytes;
}

export function seal(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = random(NONCE_LEN);
  let sealed: Uint8Array;
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    sealed = Buffer.concat([nonce, body, cipher.getAuthTag()]);
  } catch {
    throw failedWith("encryption failed", RING_UNSPECIFIED);
  }
  return new Uint8Array(sealed);
}

export function open(key: Uint8Array, encrypted: Uint8Array): Uint8Array {
  if (encrypted.length < NONCE_LEN) {
    throw failure("the encrypted value is too short");
  }
  const nonce = encrypted.subarray(0, NONCE_LEN);
  const sealed = encrypted.subarray(NONCE_LEN);
  if (sealed.length < TAG_LEN) {
    throw failedWith("decryption failed", RING_UNSPECIFIED);
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_LEN));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_LEN)), decipher.final()]);
    return new Uint8Array(plain);
  } catch {
    throw failedWith("decryption failed", RING_UNSPECIFIED);
  }
}

/// How `ring::error::Unspecified` displays.
const RING_UNSPECIFIED = "ring::error::Unspecified";

/// `n` random bytes.
export function random(n: number): Uint8Array {
  return new Uint8Array(randomBytes(n));
}

/// 32 random bytes as URL-safe base64: passwords and webhook secrets.
export function token(): string {
  return b64UrlNoPadEncode(random(32));
}

/// Whether `signature` (base64) is the HMAC-SHA256 of `body` under `secret`, in constant time.
export function signed(secret: string, body: Uint8Array, signature: string): boolean {
  let tag: Uint8Array;
  try {
    tag = decodeBase64(signature.trim());
  } catch {
    return false;
  }
  const expected = createHmac("sha256", secret).update(body).digest();
  return tag.length === expected.length && timingSafeEqual(tag, expected);
}

/// `failure` with its cause after the message.
export function failedWith(message: string, cause: unknown): OmzError {
  const text = cause instanceof Error ? cause.message : String(cause);
  return failure(`${message}: ${text}`);
}

function failure(message: string): OmzError {
  log.error("ERP secret handling failed", { message });
  return OmzError.domain(
    500,
    "erp_encryption_failed",
    `ERP secret handling failed: ${message}`,
    "Check the server log and the erp.encryption_key setting.",
  );
}

// The Rust `base64` crate uses padded canonical `STANDARD` and unpadded `URL_SAFE_NO_PAD`.
// Core's strict helper decodes them.

/// `bytes` as standard padded base64.
export function b64Encode(bytes: Uint8Array): string {
  return bytes.toBase64();
}

/// `bytes` as URL-safe base64 without padding.
export function b64UrlNoPadEncode(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}
