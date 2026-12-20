// Encrypts upstream secrets at rest.
//
// Stored format (identical to v0.2.5): `nonce (12 bytes) || AES-256-GCM ciphertext || tag (16 bytes)`,
// no associated data. The key is 32 random bytes kept in `omz.settings` under `connections.secret_key`
// as a JSON string in unpadded URL-safe base64, created on first use.

import { type CipherGCM, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import {
  type AppState,
  decodeBase64UrlNoPad,
  jsonParam,
  logger,
  OmzError,
  settings,
  string,
} from "../../core/index.ts";

const log = logger("omz_connections::crypto");

export const KEY_SETTING = "connections.secret_key";
export const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

/// Encrypts `secret` with the server's connection key: what goes into `secret_ciphertext`.
export async function encryptSecret(state: AppState, secret: string): Promise<Uint8Array> {
  return encryptWithKey(await encryptionKey(state), secret);
}

/// Decrypts a stored `secret_ciphertext`.
export async function decryptSecret(state: AppState, stored: Uint8Array): Promise<string> {
  return decryptWithKey(await encryptionKey(state), stored);
}

/// `nonce || ciphertext || tag` of `secret` under `key`, with a fresh random nonce.
export function encryptWithKey(key: Uint8Array, secret: string): Uint8Array {
  let nonce: Buffer;
  let cipher: CipherGCM;
  try {
    nonce = randomBytes(NONCE_LENGTH);
    cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LENGTH });
  } catch (error) {
    throw cryptoError(error);
  }
  const encrypted = Buffer.concat([cipher.update(Buffer.from(secret, "utf8")), cipher.final()]);
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]);
}

/// The secret in `stored` (`nonce || ciphertext || tag`); fails on a wrong key, a changed byte or bad UTF-8.
export function decryptWithKey(key: Uint8Array, stored: Uint8Array): string {
  if (key.length !== KEY_LENGTH) throw cryptoError("invalid key length");
  if (stored.length <= NONCE_LENGTH) {
    throw cryptoError("ciphertext is too short");
  }
  const nonce = stored.subarray(0, NONCE_LENGTH);
  const ciphertext = stored.subarray(NONCE_LENGTH);
  // aes-gcm: anything shorter than the tag is an `aead::Error`.
  if (ciphertext.length < TAG_LENGTH) throw cryptoError("aead::Error");
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LENGTH));
    plaintext = Buffer.concat([
      decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LENGTH)),
      decipher.final(),
    ]);
  } catch {
    throw cryptoError("aead::Error");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plaintext);
  } catch (error) {
    throw cryptoError(error);
  }
}

/// The 32-byte key, created and stored on first use (a concurrent first use keeps whichever key won).
/// A stored key is one plain read; only the first use opens a transaction to create it.
async function encryptionKey(state: AppState): Promise<Uint8Array> {
  const db = state.db();
  let saved: string;
  try {
    saved = (await settings.get(db.sql, KEY_SETTING, string())) ?? (await createKey(db));
  } catch (error) {
    throw OmzError.from(error);
  }
  const decoded = decodeUrlSafeNoPad(saved);
  if (decoded === null) throw cryptoError("invalid base64 key");
  if (decoded.length !== KEY_LENGTH) throw cryptoError(`key has ${decoded.length} bytes`);
  return decoded;
}

/// Creates the key unless a concurrent first use stored one, and answers the stored one.
async function createKey(db: ReturnType<AppState["db"]>): Promise<string> {
  return await db.sql.begin(async (tx) => {
    const current = await settings.get(tx, KEY_SETTING, string());
    if (current === undefined) {
      let key: Buffer;
      try {
        key = randomBytes(KEY_LENGTH);
      } catch (error) {
        throw cryptoError(error);
      }
      const encoded = key.toString("base64url");
      await tx.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [
        KEY_SETTING,
        jsonParam(tx, encoded),
      ]);
    }
    const stored = await settings.get(tx, KEY_SETTING, string());
    if (stored === undefined) throw cryptoError("encryption key setting was not stored");
    return stored;
  });
}

/// The base64 crate's `URL_SAFE_NO_PAD.decode`; `null` where the crate returned an error.
export function decodeUrlSafeNoPad(text: string): Uint8Array | null {
  try {
    return decodeBase64UrlNoPad(text);
  } catch {
    return null;
  }
}

/// `secret_crypto_failed`: 500, logged with its cause.
function cryptoError(source: unknown): OmzError {
  log.error("connection secret processing failed", {
    error: source instanceof Error ? `${source.name}: ${source.message}` : String(source),
  });
  return OmzError.domain(
    500,
    "secret_crypto_failed",
    "stored connection secret could not be processed",
    "Check the server settings and retry.",
  );
}
