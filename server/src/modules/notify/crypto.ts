// The module's server key seals the Apple push key at rest.
//
// This format opens keys saved by the Rust server in v0.2.5:
// standard base64 (with padding) of a 12-byte nonce, AES-256-GCM ciphertext and a 16-byte tag.
// The server key itself is the setting `notify.encryption_key`, a JSON string of base64 of 32 bytes.

import { createCipheriv, createDecipheriv, getRandomValues } from "node:crypto";

import { decodeBase64, jsonParam, logger, OmzError, settings, type Sql, string } from "../../core/index.ts";

const log = logger("omz_notify::crypto");

const KEY_SETTING = "notify.encryption_key";
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

/** `plaintext` sealed with the module's server key, as base64 of nonce and ciphertext. */
export async function seal(pool: Sql, plaintext: Uint8Array): Promise<string> {
  const key = await cipher(pool);
  const nonce = random(NONCE_LENGTH);
  return Buffer.from(sealWith(key, nonce, plaintext)).toString("base64");
}

export async function open(pool: Sql, sealed: string): Promise<Uint8Array> {
  const bytes = fromBase64(sealed);
  if (bytes === null) {
    throw failed("invalid base64");
  }
  if (bytes.length < NONCE_LENGTH) {
    throw failed("sealed value too short");
  }
  const key = await cipher(pool);
  return openWith(key, bytes);
}

/** Nonce, ciphertext and tag of `plaintext` under `key`, laid out as the `aes-gcm` crate's `encrypt`. */
export function sealWith(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Uint8Array {
  try {
    const encrypt = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LENGTH });
    const body = Buffer.concat([encrypt.update(plaintext), encrypt.final()]);
    const sealed = Buffer.concat([nonce, body, encrypt.getAuthTag()]);
    return new Uint8Array(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  } catch (error) {
    throw failed(error);
  }
}

/** The plaintext of nonce, ciphertext and tag `bytes` under `key`; fails when the tag does not verify. */
export function openWith(key: Uint8Array, bytes: Uint8Array): Uint8Array {
  if (bytes.length < NONCE_LENGTH) {
    throw failed("sealed value too short");
  }
  const nonce = bytes.subarray(0, NONCE_LENGTH);
  const ciphertext = bytes.subarray(NONCE_LENGTH);
  if (ciphertext.length < TAG_LENGTH) {
    throw failed("aead::Error");
  }
  try {
    const decrypt = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LENGTH });
    decrypt.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LENGTH));
    const plain = Buffer.concat([
      decrypt.update(ciphertext.subarray(0, ciphertext.length - TAG_LENGTH)),
      decrypt.final(),
    ]);
    return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength);
  } catch (error) {
    throw failed(error);
  }
}

/** The server key, made on first use. Two servers racing keep whichever key landed first. */
async function cipher(pool: Sql): Promise<Uint8Array> {
  if ((await keyText(pool)) === null) {
    await pool.unsafe(
      "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
      [KEY_SETTING, jsonParam(pool, Buffer.from(random(32)).toString("base64"))],
    );
  }
  const encoded = await keyText(pool);
  if (encoded === null) {
    throw failed("no server key");
  }
  const key = fromBase64(encoded);
  if (key === null) {
    throw failed("invalid base64");
  }
  // `Aes256Gcm::new_from_slice` takes exactly 32 bytes.
  if (key.length !== 32) {
    throw failed("InvalidLength");
  }
  return key;
}

/** `settings::get::<String>`: a value that is not a JSON string is `Error::Json`. */
async function keyText(pool: Sql): Promise<string | null> {
  const value = await settings.get(pool, KEY_SETTING, string());
  return value ?? null;
}

/** `n` bytes from the operating system's random source. */
export function random(n: number): Uint8Array {
  return getRandomValues(new Uint8Array(n));
}

/** Standard base64 with padding and zero trailing bits (the `base64` crate's `STANDARD`); `null` when it is not. */
export function fromBase64(text: string): Uint8Array | null {
  try {
    return decodeBase64(text);
  } catch {
    return null;
  }
}

function failed(source: unknown): OmzError {
  log.error("notification secret encryption failed", {
    error: source instanceof Error ? source.message : String(source),
  });
  return OmzError.domain(
    500,
    "notify_encryption_failed",
    "the stored push key cannot be read or written",
    "Save the Apple push key again under Settings, Notifications.",
  );
}
