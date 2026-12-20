/**
 * The image proxy's signatures: previews never hand the browser a third-party image URL, only
 * `/api/v1/docs/unfurl/image?u=<url>&sig=<hmac>` paths this server signed, so the proxy is no open proxy.
 * The key is 32 random bytes made once per installation (migration 8021) and never leaves the database.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { type AppState, one } from "../../../core/index.ts";
import { check } from "./policy.ts";

/** The image route as a browser loads it. */
export const IMAGE_PATH = "/api/v1/docs/unfurl/image";
/** Hex characters of the signature kept (192 bits). */
export const SIGNATURE_CHARS = 48;
const SIGNATURE_DOMAIN = "omz/docs-unfurl-image/v1\n";
const KEY_BYTES = 32;

const encoder = new TextEncoder();

/** The installation's proxy key. */
export class Key {
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    if (bytes.length !== KEY_BYTES) throw new RangeError("a proxy key is 32 bytes");
    this.#bytes = Uint8Array.from(bytes);
  }

  /** The key bytes (never logged). */
  bytes(): Uint8Array {
    return this.#bytes;
  }

  equals(other: Key): boolean {
    return Buffer.from(this.#bytes).equals(Buffer.from(other.#bytes));
  }

  toString(): string {
    return "Key(***)";
  }

  toJSON(): string {
    return "Key(***)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Key(***)";
  }
}

// `OnceCell<Key>`: concurrent callers share one load; a failed load leaves the cell empty for the next caller.
class Loaded {
  value: Key | null = null;
  pending: Promise<Key> | null = null;
}

const LOADED = Symbol("docs.unfurl.sign");

/** The proxy key: read once per process, made on first use. */
export async function key(state: AppState): Promise<Key> {
  const loaded = state.extension(LOADED, () => new Loaded());
  for (;;) {
    if (loaded.value !== null) return loaded.value;
    if (loaded.pending === null) {
      const run = load(state).then((found) => {
        loaded.value = found;
        return found;
      });
      loaded.pending = run;
      try {
        return await run;
      } finally {
        loaded.pending = null;
      }
    }
    try {
      return await loaded.pending;
    } catch {
      // The initializing caller got the error; a waiter tries the load itself, as tokio's OnceCell does.
    }
  }
}

async function load(state: AppState): Promise<Key> {
  const sql = state.db().pool();
  const fresh = createHash("sha256")
    .update(uuidBytes(randomUUID()))
    .update(uuidBytes(randomUUID()))
    .digest();
  await sql.unsafe(
    "INSERT INTO omz.docs_unfurl_key (id, key) VALUES (true, $1) ON CONFLICT (id) DO NOTHING",
    [fresh],
  );
  const row = one(await sql.unsafe<{ key: Uint8Array }[]>("SELECT key FROM omz.docs_unfurl_key WHERE id"));
  const stored = row.key;
  return new Key(stored.length === KEY_BYTES ? Uint8Array.from(stored) : Uint8Array.from(fresh));
}

function uuidBytes(id: string): Buffer {
  return Buffer.from(id.replaceAll("-", ""), "hex");
}

/** Exported for tests: HMAC-SHA256(key, domain ‖ url). */
export function hmac(k: Key, url: string): Uint8Array {
  return Uint8Array.from(createHmac("sha256", k.bytes()).update(SIGNATURE_DOMAIN).update(encoder.encode(url)).digest());
}

/** Lower-case hex of HMAC-SHA256(key, domain ‖ url), first 48 characters. */
export function signature(k: Key, url: string): string {
  return Buffer.from(hmac(k, url)).toString("hex").slice(0, SIGNATURE_CHARS);
}

/** True when `sig` is this server's signature of exactly `url`, compared in constant time. */
export function verify(k: Key, url: string, sig: string): boolean {
  const want = encoder.encode(signature(k, url));
  const got = encoder.encode(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The same-origin path a browser loads for `url` (already checked and normalized by the policy). */
export function proxied(k: Key, url: string): string {
  // `form_urlencoded::byte_serialize` of the url: URLSearchParams' serializer (`*-._` kept, space `+`).
  return `${IMAGE_PATH}?${new URLSearchParams({ u: url, sig: signature(k, url) })}`;
}

/** The signed path for a raw URL, or `null` when the policy refuses it. */
export function signUrl(k: Key, raw: string, blocked: readonly string[]): string | null {
  const safe = check(raw, blocked);
  return safe === null ? null : proxied(k, safe.key);
}
