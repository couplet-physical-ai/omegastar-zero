// Token secrets use AES-256-GCM at rest under a server key stored in settings.
// Each value uses a fresh 12-byte nonce, followed by ciphertext and a 16-byte tag, matching the Rust layout.
// The key lives in `omz.settings` under `proxmox.secret_key` as a base64url JSON string without padding.

import { createCipheriv, createDecipheriv, getRandomValues } from "node:crypto";

import { decodeBase64UrlNoPad, type Executor, jsonParam, logger, OmzError, settings, string } from "../../core/index.ts";

const log = logger("omz_proxmox::crypto");

const KEY_SETTING = "proxmox.secret_key";
const NONCE = 12;
const TAG = 16;

/** `n` random bytes from the OS. */
export function random(n: number): Uint8Array {
  try {
    return getRandomValues(new Uint8Array(n));
  } catch (error) {
    throw failed(error);
  }
}

export async function encrypt(sql: Executor, plain: Uint8Array): Promise<Uint8Array> {
  return seal(await serverKey(sql), plain);
}

export async function decrypt(sql: Executor, stored: Uint8Array): Promise<Uint8Array> {
  return open(await serverKey(sql), stored);
}

/** Seals `plain` under `key` with a fresh nonce. */
export function seal(key: Uint8Array, plain: Uint8Array): Uint8Array {
  return sealWith(key, random(NONCE), plain);
}

/** Seals `plain` under `key` with `nonce`; {@link seal} picks a random one. */
export function sealWith(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array {
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return new Uint8Array(Buffer.concat([nonce, body, cipher.getAuthTag()]));
  } catch (error) {
    throw failed(error);
  }
}

export function open(key: Uint8Array, stored: Uint8Array): Uint8Array {
  if (stored.length < NONCE) throw failed("too short");
  if (stored.length < NONCE + TAG) throw failed("aead::Error");
  try {
    const nonce = stored.subarray(0, NONCE);
    const body = stored.subarray(NONCE, stored.length - TAG);
    const tag = stored.subarray(stored.length - TAG);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
  } catch (error) {
    throw failed(error);
  }
}

/** base64url without padding, as Rust's `URL_SAFE_NO_PAD` writes it. */
export function encodeKey(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

/** base64url without padding, as Rust's `URL_SAFE_NO_PAD` reads it. */
export function decodeKey(text: string): Uint8Array {
  try {
    return decodeBase64UrlNoPad(text);
  } catch (error) {
    throw failed(error);
  }
}

async function serverKey(sql: Executor): Promise<Uint8Array> {
  await sql.unsafe(
    "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    [KEY_SETTING, jsonParam(sql, encodeKey(random(32)))],
  );
  // Rust reads it as `String`: another JSON type is a serde failure (500 `internal_error`).
  const saved = await settings.get(sql, KEY_SETTING, string());
  if (saved === undefined) throw failed("no key stored");
  const key = decodeKey(saved);
  if (key.length !== 32) throw failed(`expected 32 bytes, got ${key.length}`);
  return key;
}

function failed(source: unknown): OmzError {
  log.error("Proxmox token secret processing failed", { error: source instanceof Error ? source.message : String(source) });
  return OmzError.domain(
    500,
    "proxmox_secret_failed",
    "a stored Proxmox token secret could not be processed",
    "Check the server log.",
  );
}
