// Bitwarden client cryptography on WebCrypto: key derivation, EncStrings and RSA key wrapping.
// The server only ever sees ciphertext and the master password hash.

import { fromBase64, toBase64 } from "../../api/transport";

export { fromBase64, toBase64 };

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

/** Copies into a fresh ArrayBuffer-backed array, the form WebCrypto's types accept. */
const buf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

/** Key derivation settings, as `prelogin` reports them. Argon2 memory is in MiB. */
export type Kdf =
  | { type: "pbkdf2"; iterations: number }
  | { type: "argon2id"; iterations: number; memory: number; parallelism: number };

export const DEFAULT_KDF: Kdf = { type: "pbkdf2", iterations: 600_000 };

export async function pbkdf2(password: Uint8Array, salt: Uint8Array, iterations: number, length = 32): Promise<Uint8Array> {
  const key = await subtle().importKey("raw", buf(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await subtle().deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: buf(salt), iterations }, key, length * 8);
  return new Uint8Array(bits);
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const imported = await subtle().importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle().sign("HMAC", imported, buf(data)));
}

/** HKDF-Expand (RFC 5869) with SHA-256 and no extract step, as Bitwarden stretches its keys. */
export async function hkdfExpand(prk: Uint8Array, info: string, length: number): Promise<Uint8Array> {
  if (prk.length < 32) throw new CryptoError("prk is too small");
  const out = new Uint8Array(length);
  let previous: Uint8Array = new Uint8Array(0);
  for (let block = 1, at = 0; at < length; block += 1) {
    previous = await hmac(prk, concat(previous, utf8(info), Uint8Array.of(block)));
    out.set(previous.subarray(0, Math.min(previous.length, length - at)), at);
    at += previous.length;
  }
  return out;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", buf(data)));
}

async function argon2id(password: Uint8Array, salt: Uint8Array, kdf: Extract<Kdf, { type: "argon2id" }>): Promise<Uint8Array> {
  const { argon2id: hash } = await import("hash-wasm");
  return hash({
    password,
    salt,
    iterations: kdf.iterations,
    memorySize: kdf.memory * 1024,
    parallelism: kdf.parallelism,
    hashLength: 32,
    outputType: "binary",
  });
}

/** The salt Bitwarden uses: the account email, trimmed and lowercased. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Derives the 32-byte master key from the master password. */
export async function deriveMasterKey(password: string, salt: string, kdf: Kdf): Promise<Uint8Array> {
  const normalized = utf8(normalizeEmail(salt));
  if (kdf.type === "pbkdf2") return pbkdf2(utf8(password), normalized, kdf.iterations);
  return argon2id(utf8(password), await sha256(normalized), kdf);
}

/** What the client sends as its password: PBKDF2 of the master key salted with the password, one round. */
export async function masterPasswordHash(masterKey: Uint8Array, password: string): Promise<string> {
  return toBase64(await pbkdf2(masterKey, utf8(password), 1));
}

/** A 64-byte AES-256-CBC + HMAC-SHA256 key: 32 bytes to encrypt, 32 to authenticate. */
export class SymmetricKey {
  readonly enc: Uint8Array;
  readonly mac: Uint8Array;

  constructor(enc: Uint8Array, mac: Uint8Array) {
    if (enc.length !== 32 || mac.length !== 32) throw new CryptoError("a symmetric key has two 32-byte halves");
    this.enc = enc;
    this.mac = mac;
  }

  static fromBytes(bytes: Uint8Array): SymmetricKey {
    if (bytes.length !== 64) throw new CryptoError(`expected a 64-byte key, got ${bytes.length} bytes`);
    return new SymmetricKey(bytes.slice(0, 32), bytes.slice(32, 64));
  }

  static generate(): SymmetricKey {
    return SymmetricKey.fromBytes(randomBytes(64));
  }

  bytes(): Uint8Array {
    return concat(this.enc, this.mac);
  }
}

/** Stretches the master key into the key that protects the user key. */
export async function stretchMasterKey(masterKey: Uint8Array): Promise<SymmetricKey> {
  return new SymmetricKey(await hkdfExpand(masterKey, "enc", 32), await hkdfExpand(masterKey, "mac", 32));
}

/** Encrypts to an EncString of type 2: `2.<iv>|<ciphertext>|<mac>`, AES-256-CBC then HMAC-SHA256 over iv and ciphertext. */
export async function encrypt(plain: Uint8Array, key: SymmetricKey, iv: Uint8Array = randomBytes(16)): Promise<string> {
  const aes = await subtle().importKey("raw", buf(key.enc), "AES-CBC", false, ["encrypt"]);
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-CBC", iv: buf(iv) }, aes, buf(plain)));
  const mac = await hmac(key.mac, concat(iv, data));
  return `2.${toBase64(iv)}|${toBase64(data)}|${toBase64(mac)}`;
}

/** Encrypts a file the way Bitwarden stores attachments: one type byte 2, then iv, mac and ciphertext. */
export async function encryptBuffer(plain: Uint8Array, key: SymmetricKey, iv: Uint8Array = randomBytes(16)): Promise<Uint8Array> {
  const aes = await subtle().importKey("raw", buf(key.enc), "AES-CBC", false, ["encrypt"]);
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-CBC", iv: buf(iv) }, aes, buf(plain)));
  return concat(Uint8Array.of(2), iv, await hmac(key.mac, concat(iv, data)), data);
}

/** Decrypts what `encryptBuffer` makes, checking the MAC first. */
export async function decryptBuffer(sealed: Uint8Array, key: SymmetricKey): Promise<Uint8Array> {
  if (sealed[0] !== 2 || sealed.length < 1 + 16 + 32 + 16) throw new CryptoError("not an encrypted file of type 2");
  const iv = sealed.subarray(1, 17);
  const mac = sealed.subarray(17, 49);
  const data = sealed.subarray(49);
  if (!equalBytes(mac, await hmac(key.mac, concat(iv, data)))) throw new CryptoError("MAC mismatch: wrong key or damaged data");
  const aes = await subtle().importKey("raw", buf(key.enc), "AES-CBC", false, ["decrypt"]);
  return new Uint8Array(await subtle().decrypt({ name: "AES-CBC", iv: buf(iv) }, aes, buf(data)));
}

export const encryptText = (text: string, key: SymmetricKey): Promise<string> => encrypt(utf8(text), key);

function encType(value: string): { type: number; body: string } {
  const dot = value.indexOf(".");
  if (dot < 1) throw new CryptoError("not an EncString");
  return { type: Number(value.slice(0, dot)), body: value.slice(dot + 1) };
}

/** Decrypts an EncString of type 2, checking its MAC first. */
export async function decrypt(value: string, key: SymmetricKey): Promise<Uint8Array> {
  const { type, body } = encType(value);
  if (type !== 2) throw new CryptoError(`unsupported EncString type ${type}`);
  const [iv, data, mac] = body.split("|").map(fromBase64);
  if (!iv || !data || !mac) throw new CryptoError("malformed EncString");
  if (!equalBytes(mac, await hmac(key.mac, concat(iv, data)))) throw new CryptoError("MAC mismatch: wrong key or damaged data");
  const aes = await subtle().importKey("raw", buf(key.enc), "AES-CBC", false, ["decrypt"]);
  return new Uint8Array(await subtle().decrypt({ name: "AES-CBC", iv: buf(iv) }, aes, buf(data)));
}

export const decryptText = async (value: string, key: SymmetricKey): Promise<string> => fromUtf8(await decrypt(value, key));

/** An RSA-2048 key pair as DER: SPKI public key and PKCS#8 private key. */
export interface KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

const oaep = (hash: "SHA-1" | "SHA-256") => ({ name: "RSA-OAEP", hash });

export async function generateKeyPair(): Promise<KeyPair> {
  const pair = await subtle().generateKey(
    { ...oaep("SHA-1"), modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) },
    true,
    ["encrypt", "decrypt"],
  );
  return {
    publicKey: new Uint8Array(await subtle().exportKey("spki", pair.publicKey)),
    privateKey: new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey)),
  };
}

/** Wraps `plain` for the holder of `publicKey` (SPKI DER) as an EncString of type 4, RSA-OAEP with SHA-1. */
export async function rsaEncrypt(plain: Uint8Array, publicKey: Uint8Array): Promise<string> {
  const key = await subtle().importKey("spki", buf(publicKey), oaep("SHA-1"), false, ["encrypt"]);
  return `4.${toBase64(new Uint8Array(await subtle().encrypt("RSA-OAEP", key, buf(plain))))}`;
}

/** Unwraps an EncString of type 3 (OAEP SHA-256), 4 (OAEP SHA-1) or 6 (type 4 with an unused MAC). */
export async function rsaDecrypt(value: string, privateKey: Uint8Array): Promise<Uint8Array> {
  const { type, body } = encType(value);
  const hash = type === 3 ? "SHA-256" : type === 4 || type === 6 ? "SHA-1" : null;
  if (!hash) throw new CryptoError(`unsupported RSA EncString type ${type}`);
  const data = fromBase64(body.split("|")[0] ?? "");
  const key = await subtle().importKey("pkcs8", buf(privateKey), oaep(hash), false, ["decrypt"]);
  return new Uint8Array(await subtle().decrypt("RSA-OAEP", key, buf(data)));
}
