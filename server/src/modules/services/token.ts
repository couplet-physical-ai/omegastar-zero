// The `X-Omz-Actor` token: a 60-second `EdDSA` JWT that tells a service who is calling, and the JWKS
// that verifies it.
//
// Compatibility with the Rust server:
// - The key is Ed25519 (ring). It is stored in `omz.settings` under `services.actor_key` as
//   `{"kid": …, "sealed": <standard base64 of the encrypted PKCS#8 document>}`; the PKCS#8 document is ring's
//   v2 layout (seed and public key). This file reads that layout and writes it, so keys move both ways.
// - Signing is jose's `CompactSign` over the exact claims bytes (Ed25519 signatures are deterministic: the same
//   key and claims give the same token as the Rust server). Keys are made and imported by node:crypto; the only
//   home-grown part is the ring v2 PKCS#8 reader/writer below (see its KEEP note).
// - JSON: the header and JWKS came from `json!` (sorted keys, serde_json without `preserve_order`);
//   the claims from the `Claims` struct (declaration order, `key_id` left out when absent).
// Failures throw `OmzError` (500 `actor_key_failed`).

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { CompactSign } from "jose";
import { z } from "zod";

import {
  type AppState,
  deserializeJsonText,
  i64Exact,
  jsonParam,
  logger,
  newId,
  OmzError,
  type PgConnectOptions,
  parseUuid,
  query,
  serde,
  settings,
  string,
  uuid,
} from "../../core/index.ts";
import { decodeBase64, decrypt, encrypt } from "./crypto.ts";

const log = logger("omz_services::token");

const KEY_SETTING = "services.actor_key";
/** Seconds an actor token is valid. */
export const LIFETIME = 60;
/** The `iss` claim of every actor token. */
export const ISSUER = "omegastar-zero";

/** Signing keys per database, so each server keeps one key for its life. */
const KEYS = new Map<string, Signer>();

/** Who calls a service, as the claims of the actor token (wire type: field names and order as serde wrote them). */
export interface Claims {
  iss: string;
  /** The module id. */
  aud: string;
  /** The person's id. */
  sub: string;
  email: string;
  name: string;
  /** The caller's permissions of this module only. */
  permissions: string[];
  /** `user`, `api_key` or `agent`. */
  actor_type: string;
  key_id?: string | null;
  /** An `i64`: a `bigint` beyond 2^53 (read from a token), written back as a plain integer. */
  iat: number | bigint;
  /** An `i64`, as `iat`. */
  exp: number | bigint;
  jti: string;
}

/** `i64`: core's serde layer reads it as Rust did (a float is the wrong type, `2^63` the wrong value), exact. */
const I64 = i64Exact();

/**
 * `Claims` as its derived `Deserialize` reads it: every field required except `key_id` (`#[serde(default)]`),
 * unknown keys ignored, UUIDs and `i64`s checked by core's serde layer. Read it with [`readClaims`].
 */
export const ClaimsSchema = serde(
  z.object({
    iss: string(),
    aud: string(),
    sub: uuid(),
    email: string(),
    name: string(),
    permissions: z.array(string()),
    actor_type: string(),
    key_id: uuid().nullish(),
    iat: I64,
    exp: I64,
    jti: uuid(),
  }),
  { name: "Claims" },
);

/** `Uuid` as it serializes: the hyphenated lowercase form, whichever form was read. */
function hyphenated(text: string): string {
  const parsed = parseUuid(text);
  if (typeof parsed !== "string") throw new Error(`not a UUID: ${text}`);
  return parsed;
}

/** An `i64` as a number when exact, else a `bigint`. */
function int(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** `serde_json::from_slice::<Claims>(bytes)`: the claims, or a thrown `SerdeError` with serde_json's text. */
export function readClaims(bytes: Uint8Array | string): Claims {
  const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const read = deserializeJsonText(text, ClaimsSchema);
  return {
    iss: read.iss,
    aud: read.aud,
    sub: hyphenated(read.sub),
    email: read.email,
    name: read.name,
    permissions: read.permissions,
    actor_type: read.actor_type,
    key_id: read.key_id === undefined || read.key_id === null ? null : hyphenated(read.key_id),
    iat: int(read.iat),
    exp: int(read.exp),
    jti: hyphenated(read.jti),
  };
}

function exact(n: number | bigint): unknown {
  return typeof n === "bigint" ? JSON.rawJSON(n.toString()) : n;
}

/** The claims as serde serialized them: declaration order, `key_id` skipped when `None`. */
export function claimsJson(made: Claims): string {
  const out: Record<string, unknown> = {
    iss: made.iss,
    aud: made.aud,
    sub: made.sub,
    email: made.email,
    name: made.name,
    permissions: made.permissions,
    actor_type: made.actor_type,
  };
  if (made.key_id !== undefined && made.key_id !== null) out["key_id"] = made.key_id;
  // `ClaimsSchema` reads an `i64` beyond 2^53 as a `bigint`; write it back exact.
  out["iat"] = exact(made.iat);
  out["exp"] = exact(made.exp);
  out["jti"] = made.jti;
  return JSON.stringify(out);
}

interface StoredKey {
  kid: string;
  /** The PKCS#8 document, encrypted, in standard base64. */
  sealed: string;
}

const StoredKeySchema = z.object({ kid: z.string(), sealed: z.string() });

// KEEP(H1 v0.2.5 data: sealed ring v2 PKCS#8 in omz.settings services.actor_key; evidence /data/omz/v03/libs/jwt-b64/RESULT.md)
// jwt-b64: 0/3 libraries vs glue 7/7. jose/WebCrypto `importPKCS8` and node `createPrivateKey` refuse ring's v2
// document. They accept either v1 documents or truncated ones that ring refused.
// This fixed-template reader takes the seed and public key from the document.
// Its inverse writes new keys in the same layout, so v0.2.5 still reads them after a downgrade.
// Template: version 1, id-Ed25519, the 32-byte seed, then the public key as [1] (early writers: [1] constructed).
const V2_HEAD = Buffer.from("3051020101300506032b657004220420", "hex");
const V2_PUBLIC = Buffer.from("812100", "hex");
const V2_LEGACY_HEAD = Buffer.from("3053020101300506032b657004220420", "hex");
const V2_LEGACY_PUBLIC = Buffer.from("a123032100", "hex");

/** The seed and public key of a ring v2 document; `null` for anything ring's `from_pkcs8` rejects by shape. */
function unwrapPkcs8(pkcs8: Uint8Array): { seed: Buffer; publicKey: Buffer } | null {
  const doc = Buffer.from(pkcs8);
  const at = (start: number, part: Buffer): boolean => doc.subarray(start, start + part.length).equals(part);
  if (doc.length === 83 && at(0, V2_HEAD) && at(48, V2_PUBLIC)) {
    return { seed: doc.subarray(16, 48), publicKey: doc.subarray(51) };
  }
  if (doc.length === 85 && at(0, V2_LEGACY_HEAD) && at(48, V2_LEGACY_PUBLIC)) {
    return { seed: doc.subarray(16, 48), publicKey: doc.subarray(53) };
  }
  return null;
}

/** A new Ed25519 key (node:crypto) written as ring's `Ed25519KeyPair::generate_pkcs8` wrote it (PKCS#8 v2). */
export function generatePkcs8(): Uint8Array {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d ?? "", "base64url");
  const publicKey = Buffer.from(jwk.x ?? "", "base64url");
  return new Uint8Array(Buffer.concat([V2_HEAD, seed, V2_PUBLIC, publicKey]));
}

/** One Ed25519 key with its id. */
export class Signer {
  private constructor(
    readonly kid: string,
    private readonly key: KeyObject,
    /** The raw public key in base64url, the JWK `x`. */
    private readonly x: string,
  ) {}

  /** Reads a PKCS#8 v2 document, checking that its public key belongs to its seed, as ring does. */
  static fromPkcs8(pkcs8: Uint8Array): Signer {
    const parts = unwrapPkcs8(pkcs8);
    if (parts === null) throw keyError("InvalidEncoding");
    const x = parts.publicKey.toString("base64url");
    let key: KeyObject;
    let derived: string | undefined;
    try {
      key = createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: parts.seed.toString("base64url"), x }, format: "jwk" });
      derived = createPublicKey(key).export({ format: "jwk" }).x;
    } catch (error) {
      throw keyError(error);
    }
    // The JWK import does not compare `x` with `d`; ring did.
    if (derived !== x) throw keyError("InconsistentComponents");
    const kid = createHash("sha256").update(parts.publicKey).digest("hex").slice(0, 16);
    return new Signer(kid, key, x);
  }

  /** `header.payload.signature` for `claims`: header `{alg, kid, typ}` in that order, payload [`claimsJson`]. */
  async signToken(made: Claims): Promise<string> {
    const payload = new TextEncoder().encode(claimsJson(made));
    return new CompactSign(payload).setProtectedHeader({ alg: "EdDSA", kid: this.kid, typ: "JWT" }).sign(this.key);
  }

  /** The public key as a JSON Web Key Set. */
  jwks(): { keys: [{ alg: string; crv: string; kid: string; kty: string; use: string; x: string }] } {
    return {
      keys: [
        {
          alg: "EdDSA",
          crv: "Ed25519",
          kid: this.kid,
          kty: "OKP",
          use: "sig",
          x: this.x,
        },
      ],
    };
  }
}

/** The person behind a call. */
export interface Who {
  id: string;
  email: string;
  name: string;
  kind: string;
  key_id: string | null;
}

/** Claims for a call to module `module` that expire [`LIFETIME`] seconds from now. */
export function claims(module: string, who: Who, permissions: string[]): Claims {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: module,
    sub: who.id,
    email: who.email,
    name: who.name,
    permissions,
    actor_type: who.kind,
    key_id: who.key_id,
    iat: now,
    exp: now + LIFETIME,
    jti: newId(),
  };
}

/** The server's signing key, made and stored (encrypted) on first use. */
export async function signer(state: AppState): Promise<Signer> {
  const place = signerPlace(state.db().connectOptions());
  const found = KEYS.get(place);
  if (found !== undefined) return found;
  const made = await load(state);
  KEYS.set(place, made);
  return made;
}

/**
 * The cache key for a server's signing key uses `<host>:<port>/<database>` from the pool's connect options.
 * These are the values returned by `get_host`, `get_port` and `get_database`.
 * The host stays as written, even when a socket is used.
 */
export function signerPlace(options: PgConnectOptions): string {
  return `${options.host}:${options.port}/${options.database ?? ""}`;
}

async function load(state: AppState): Promise<Signer> {
  const sql = state.db().pool();
  const stored = await settings.get<StoredKey>(sql, KEY_SETTING, (value) => StoredKeySchema.parse(value));
  if (stored !== undefined) {
    const sealed = decodeBase64(stored.sealed);
    if (sealed === null) throw keyError("InvalidByte");
    return Signer.fromPkcs8(await decrypt(state, sealed));
  }
  const pkcs8 = generatePkcs8();
  const made = Signer.fromPkcs8(pkcs8);
  const fresh: StoredKey = { kid: made.kid, sealed: Buffer.from(await encrypt(state, pkcs8)).toString("base64") };
  await query(() =>
    sql.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [
      KEY_SETTING,
      jsonParam(sql, fresh),
    ]),
  );
  const kept = await settings.get<StoredKey>(sql, KEY_SETTING, (value) => StoredKeySchema.parse(value));
  if (kept === undefined) throw keyError("the key was not stored");
  const sealed = decodeBase64(kept.sealed);
  if (sealed === null) throw keyError("InvalidByte");
  return Signer.fromPkcs8(await decrypt(state, sealed));
}

function keyError(source: unknown): OmzError {
  log.error("actor signing key failed", { error: source instanceof Error ? source : String(source) });
  return OmzError.domain(
    500,
    "actor_key_failed",
    "the key that signs actor tokens could not be loaded",
    "Check the server log.",
  );
}
