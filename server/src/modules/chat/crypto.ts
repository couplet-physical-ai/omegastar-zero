import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { type AppState, decodeBase64, logger, OmzError, type Sql } from "../../core/index.ts";
import { dbQuery, getText, pool } from "./storage.ts";

/** Standard base64 with padding and zero trailing bits (the `base64` crate's `STANDARD`); `null` when it is not. */
function fromBase64(text: string): Uint8Array | null {
  try {
    return decodeBase64(text);
  } catch {
    return null;
  }
}

const log = logger("omz_chat::crypto");

const ENCRYPTION_KEY_SETTING = "chat.encryption_key";
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

/** Encrypts `plaintext` with the server key: `nonce (12 bytes) || ciphertext || tag (16 bytes)`. */
export async function encrypt(state: AppState, plaintext: Uint8Array): Promise<Uint8Array> {
  return encryptWithKey(await serverKey(state), plaintext);
}

export async function decrypt(state: AppState, encrypted: Uint8Array): Promise<Uint8Array> {
  return decryptWithKey(await serverKey(state), encrypted);
}

/** Encrypts `key` and encodes it as standard, padded base64, as stored in settings. */
export async function storeOwnerKey(state: AppState, key: string): Promise<string> {
  const encrypted = await encrypt(state, new TextEncoder().encode(key));
  return Buffer.from(encrypted).toString("base64");
}

export async function readOwnerKey(state: AppState, encoded: string): Promise<string> {
  const encrypted = fromBase64(encoded);
  if (encrypted === null) {
    throw cryptoErrorFrom("invalid base64");
  }
  const key = await decrypt(state, encrypted);
  return utf8(key, cryptoErrorFrom);
}

export async function serverKey(state: AppState): Promise<Uint8Array> {
  const existing = await getText(state, ENCRYPTION_KEY_SETTING);
  if (existing !== null) {
    return decodeKey(existing);
  }
  await initializeKey(pool(state));
  const encoded = await getText(state, ENCRYPTION_KEY_SETTING);
  if (encoded === null) {
    throw cryptoError();
  }
  return decodeKey(encoded);
}

async function initializeKey(sql: Sql): Promise<void> {
  const encoded = Buffer.from(randomBytesChecked(KEY_LENGTH)).toString("base64");
  await dbQuery(
    () =>
      sql`INSERT INTO omz.settings (key, value) VALUES (${ENCRYPTION_KEY_SETTING}, ${sql.json(encoded)}) ON CONFLICT (key) DO NOTHING`,
  );
}

export function encryptWithKey(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = randomBytesChecked(NONCE_LENGTH);
  try {
    const cipher = createCipheriv("aes-256-gcm", checkedKey(key), nonce, { authTagLength: TAG_LENGTH });
    const head = cipher.update(plaintext);
    const rest = cipher.final();
    const tag = cipher.getAuthTag();
    return new Uint8Array(Buffer.concat([nonce, head, rest, tag]));
  } catch (error) {
    throw cryptoErrorFrom(error);
  }
}

export function decryptWithKey(key: Uint8Array, encrypted: Uint8Array): Uint8Array {
  if (encrypted.length < NONCE_LENGTH) {
    throw cryptoError();
  }
  const nonce = encrypted.subarray(0, NONCE_LENGTH);
  const sealed = encrypted.subarray(NONCE_LENGTH);
  try {
    if (sealed.length < TAG_LENGTH) {
      throw new Error("ciphertext shorter than the authentication tag");
    }
    const ciphertext = sealed.subarray(0, sealed.length - TAG_LENGTH);
    const tag = sealed.subarray(sealed.length - TAG_LENGTH);
    const decipher = createDecipheriv("aes-256-gcm", checkedKey(key), nonce, {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAuthTag(tag);
    const head = decipher.update(ciphertext);
    const rest = decipher.final();
    return new Uint8Array(Buffer.concat([head, rest]));
  } catch (error) {
    throw cryptoErrorFrom(error);
  }
}

/** Decodes the stored server key: standard, padded, canonical base64 of exactly 32 bytes. */
export function decodeKey(encoded: string): Uint8Array {
  const bytes = fromBase64(encoded);
  if (bytes === null) {
    throw cryptoErrorFrom("invalid base64");
  }
  if (bytes.length !== KEY_LENGTH) {
    throw cryptoErrorFrom(`expected ${KEY_LENGTH} bytes, got ${bytes.length}`);
  }
  return bytes;
}

export function randomBytesChecked(length: number): Uint8Array {
  try {
    return new Uint8Array(randomBytes(length));
  } catch (error) {
    throw cryptoErrorFrom(error);
  }
}

/** Strict UTF-8 decoding, as `String::from_utf8`, failing with `fail(cause)`. */
export function utf8(bytes: Uint8Array, fail: (source: unknown) => Error): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw fail(error);
  }
}

function checkedKey(key: Uint8Array): Uint8Array {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`invalid key length ${key.length}`);
  }
  return key;
}

function cryptoErrorFrom(source: unknown): OmzError {
  log.error("chat credential encryption failed", { error: source instanceof Error ? `${source.name}: ${source.message}` : String(source) });
  return cryptoError();
}

function cryptoError(): OmzError {
  return OmzError.domain(
    500,
    "chat_encryption_failed",
    "chat credential encryption failed",
    "Check the server encryption setting and try again.",
  );
}
