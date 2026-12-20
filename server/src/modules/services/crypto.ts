// Secrets at rest: AES-256-GCM under a server key kept in the settings, and random values.
//
// Sealed layout: 12-byte random nonce || ciphertext || 16-byte GCM tag, with no associated data.
// The key is 32 random bytes stored in `omz.settings` under `services.secret_key` as a JSON string
// in URL-safe base64 without padding.
// Failures throw `OmzError` (500 `service_secret_failed`), as the Rust functions returned `Err`.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import {
  type AppState,
  Base64Error,
  decodeBase64 as coreDecodeBase64,
  decodeBase64UrlNoPad as coreDecodeBase64UrlNoPad,
  jsonParam,
  logger,
  OmzError,
  query,
  settings,
  string,
} from "../../core/index.ts";

const log = logger("omz_services::crypto");

const KEY_SETTING = "services.secret_key";
const NONCE = 12;
const TAG = 16;

/** `bytes` random bytes as lowercase hex. */
export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

/** Seals `plain` with the server key. */
export async function encrypt(state: AppState, plain: Uint8Array): Promise<Uint8Array> {
  return seal(await serverKey(state), plain);
}

/** Opens a value sealed by [`encrypt`] (by this server or by the Rust server before it). */
export async function decrypt(state: AppState, stored: Uint8Array): Promise<Uint8Array> {
  return open(await serverKey(state), stored);
}

/** AES-256-GCM: random nonce, then the ciphertext with its tag. */
export function seal(key: Uint8Array, plain: Uint8Array): Uint8Array {
  try {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return new Uint8Array(Buffer.concat([nonce, body, cipher.getAuthTag()]));
  } catch (error) {
    throw failed(error);
  }
}

/** Opens what [`seal`] made; fails on a wrong key, a changed byte or a value too short to hold a nonce and tag. */
export function open(key: Uint8Array, stored: Uint8Array): Uint8Array {
  if (stored.length < NONCE) throw failed("too short");
  const nonce = stored.subarray(0, NONCE);
  const sealed = stored.subarray(NONCE);
  if (sealed.length < TAG) throw failed("aead::Error");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]);
    return new Uint8Array(plain);
  } catch (error) {
    throw failed(error);
  }
}

async function serverKey(state: AppState): Promise<Uint8Array> {
  const sql = state.db().pool();
  const key = randomBytes(32);
  await query(() =>
    sql.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [
      KEY_SETTING,
      jsonParam(sql, encodeBase64UrlNoPad(key)),
    ]),
  );
  const saved = await settings.get(sql, KEY_SETTING, string());
  if (saved === undefined) throw failed("no key stored");
  const decoded = decodeBase64UrlNoPad(saved);
  if (decoded === null) throw failed("InvalidByte");
  if (decoded.length !== 32) throw failed(decoded);
  return decoded;
}

function failed(source: unknown): OmzError {
  log.error("service secret processing failed", { error: source instanceof Error ? source : String(source) });
  return OmzError.domain(
    500,
    "service_secret_failed",
    "a stored service secret could not be processed",
    "Check the server log.",
  );
}

// base64: encoders are Buffer built-ins, strict decoders are core's (base64 0.22 engines)

/** `URL_SAFE_NO_PAD.encode`. */
export function encodeBase64UrlNoPad(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** `STANDARD.encode` (with `=` padding). */
export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** `URL_SAFE_NO_PAD.decode` (core's strict engine); `null` where the Rust engine returned an error. */
export function decodeBase64UrlNoPad(text: string): Uint8Array | null {
  try {
    return coreDecodeBase64UrlNoPad(text);
  } catch (error) {
    if (error instanceof Base64Error) return null;
    throw error;
  }
}

/** `STANDARD.decode` (core's strict engine); `null` where the Rust engine returned an error. */
export function decodeBase64(text: string): Uint8Array | null {
  try {
    return coreDecodeBase64(text);
  } catch (error) {
    if (error instanceof Base64Error) return null;
    throw error;
  }
}
