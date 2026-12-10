// Who is calling: the server signs every proxied request with a short-lived EdDSA token in `X-Omz-Actor`.
// The service checks the token against the server's JWKS and reads the caller from its claims.
import { type KeyObject, createPublicKey, verify } from "node:crypto";

/** The header the server puts the actor token in. */
export const ACTOR_HEADER = "x-omz-actor";
/** The `iss` claim of every actor token. */
export const ISSUER = "omegastar-zero";
/** Seconds a token may look expired or not yet issued because the clocks differ. */
const LEEWAY = 5;
/** How long a fetched key set is trusted before it is fetched again. */
const JWKS_TTL_MS = 10 * 60 * 1000;
/** The shortest wait between two fetches caused by an unknown key id. */
const REFETCH_MS = 30 * 1000;

/** The claims of an actor token, as the server signs them. */
export interface ActorClaims {
  iss: string;
  /** The module id the token is for. */
  aud: string;
  /** The person's id. */
  sub: string;
  email: string;
  name: string;
  /** The caller's permissions of this module only. */
  permissions: string[];
  actor_type: ActorType;
  key_id?: string;
  iat: number;
  exp: number;
  jti: string;
}

/** `user` signed in to the app, `api_key` a personal API key, `agent` an MCP tool call, `system` the server itself (events). */
export type ActorType = "user" | "api_key" | "agent" | "system";

/** The person (or agent acting for them) behind a request. */
export interface Actor {
  /** The person's id, the same id People and Access use. */
  id: string;
  email: string;
  name: string;
  /** Only this module's permissions, such as `procure:approve`; the server leaves out every other module's. */
  permissions: string[];
  type: ActorType;
  /** The API key's id when `type` is `api_key` or `agent` with a key. */
  keyId?: string;
  /** The module the token was made for. */
  module: string;
  claims: ActorClaims;
}

export interface JsonWebKeySet {
  keys: Array<Record<string, unknown>>;
}

/** Where keys come from and which module the tokens must be for. Everything defaults to the environment. */
export interface VerifyOptions {
  /** A fixed key set, as tests use; else `jwksUrl` is fetched. */
  jwks?: JsonWebKeySet;
  /** Defaults to `OMZ_JWKS_URL`. */
  jwksUrl?: string;
  /** Defaults to `OMZ_MODULE_ID`; tokens for other modules are refused. */
  moduleId?: string;
  /** Seconds since the epoch; defaults to now. */
  now?: number;
  fetch?: typeof fetch;
}

let defaults: VerifyOptions = {};

/** Sets options every later check uses unless it passes its own, as the test helpers do. */
export function configure(options: VerifyOptions): void {
  defaults = { ...options };
}

const env = (name: string): string | undefined => (typeof process === "undefined" ? undefined : process.env[name]);

interface CachedSet {
  keys: Map<string, KeyObject>;
  fetchedAt: number;
}

const cache = new Map<string, CachedSet>();

/** Forgets fetched key sets, so the next check fetches again. */
export function clearJwksCache(): void {
  cache.clear();
}

function keysOf(set: JsonWebKeySet): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const jwk of set.keys ?? []) {
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") continue;
    const kid = typeof jwk.kid === "string" ? jwk.kid : "";
    keys.set(kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" }));
  }
  return keys;
}

async function fetchKeys(url: string, fetcher: typeof fetch): Promise<Map<string, KeyObject>> {
  const response = await fetcher(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`the key set at ${url} answered HTTP ${response.status}`);
  const keys = keysOf((await response.json()) as JsonWebKeySet);
  cache.set(url, { keys, fetchedAt: Date.now() });
  return keys;
}

async function keyFor(kid: string, options: VerifyOptions): Promise<KeyObject | undefined> {
  if (options.jwks) return keysOf(options.jwks).get(kid);
  const url = options.jwksUrl ?? env("OMZ_JWKS_URL");
  if (!url) throw new Error("no key set: set OMZ_JWKS_URL or pass jwks");
  const fetcher = options.fetch ?? fetch;
  const cached = cache.get(url);
  const age = cached ? Date.now() - cached.fetchedAt : Number.POSITIVE_INFINITY;
  if (cached && age < JWKS_TTL_MS && (cached.keys.has(kid) || age < REFETCH_MS)) return cached.keys.get(kid);
  return (await fetchKeys(url, fetcher)).get(kid);
}

const decode = (part: string): Buffer => Buffer.from(part, "base64url");

function parseJson(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(decode(part).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isClaims(value: Record<string, unknown>): value is Record<string, unknown> & ActorClaims {
  return (
    typeof value.sub === "string" &&
    typeof value.aud === "string" &&
    typeof value.exp === "number" &&
    typeof value.iat === "number" &&
    Array.isArray(value.permissions) &&
    value.permissions.every((p) => typeof p === "string") &&
    typeof value.actor_type === "string"
  );
}

/**
 * Checks an actor token and returns its claims, or throws why it is not valid:
 * a bad shape or signature, another issuer or module, or a time outside its minute.
 */
export async function verifyToken(token: string, options: VerifyOptions = {}): Promise<ActorClaims> {
  const merged = { ...defaults, ...options };
  const parts = token.split(".");
  const [head, body, signature] = parts;
  if (parts.length !== 3 || !head || !body || !signature) throw new Error("not a JWT");
  const header = parseJson(head);
  if (!header || header.alg !== "EdDSA") throw new Error("the token is not EdDSA");
  const key = await keyFor(typeof header.kid === "string" ? header.kid : "", merged);
  if (!key) throw new Error("the token's key is not in the key set");
  if (!verify(null, Buffer.from(`${head}.${body}`), key, decode(signature))) throw new Error("bad signature");
  const claims = parseJson(body);
  if (!claims || !isClaims(claims)) throw new Error("the token's claims are not an actor");
  if (claims.iss !== ISSUER) throw new Error(`the token was issued by ${String(claims.iss)}`);
  const module = merged.moduleId ?? env("OMZ_MODULE_ID");
  if (module && claims.aud !== module) throw new Error(`the token is for module ${claims.aud}, not ${module}`);
  const now = merged.now ?? Math.floor(Date.now() / 1000);
  if (claims.exp + LEEWAY < now) throw new Error("the token expired");
  if (claims.iat - LEEWAY > now) throw new Error("the token is not valid yet");
  return claims;
}

/** The actor of verified claims. */
export function actorOf(claims: ActorClaims): Actor {
  return {
    id: claims.sub,
    email: claims.email,
    name: claims.name,
    permissions: claims.permissions,
    type: claims.actor_type,
    ...(claims.key_id ? { keyId: claims.key_id } : {}),
    module: claims.aud,
    claims,
  };
}

/** Anything a request's headers can be read from. */
export type HeaderSource =
  | Request
  | Headers
  | { headers: Headers | Record<string, string | string[] | undefined> }
  | Record<string, string | string[] | undefined>;

/** The `X-Omz-Actor` value of a request, a `Headers` object or a plain header record. */
export function actorHeader(source: HeaderSource | null | undefined): string | undefined {
  if (!source) return undefined;
  const headers = source instanceof Headers ? source : "headers" in source && source.headers ? source.headers : source;
  if (headers instanceof Headers) return headers.get(ACTOR_HEADER) ?? undefined;
  const record = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(record).find((name) => name.toLowerCase() === ACTOR_HEADER);
  const value = key === undefined ? undefined : record[key];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The actor of a request, or `null` when it carries no valid token (anonymous on a public path,
 * or not sent by the server). Pass a token string, a `Request`, `Headers` or Node's `req.headers`.
 */
export async function verifyActor(
  source: HeaderSource | string | null | undefined,
  options: VerifyOptions = {},
): Promise<Actor | null> {
  const token = typeof source === "string" ? source : actorHeader(source);
  if (!token) return null;
  try {
    return actorOf(await verifyToken(token, options));
  } catch {
    return null;
  }
}

/** Whether the actor holds `permission`. The module's `admin` level holds them all; `write` holds `read`. */
export function hasPermission(actor: Actor | null | undefined, permission: string): boolean {
  if (!actor) return false;
  const held = new Set(actor.permissions);
  if (held.has(permission) || held.has(`${actor.module}:admin`)) return true;
  return permission === `${actor.module}:read` && held.has(`${actor.module}:write`);
}

/** The JSON error body the server uses, so callers see one shape everywhere. */
export function errorBody(code: string, message: string, hint = ""): { error: { code: string; message: string; hint: string } } {
  return { error: { code, message, hint } };
}

/** Why a request may not go on: `401` without an actor, `403` without the permissions; `null` when it may. */
export function refusal(
  actor: Actor | null,
  required: readonly string[],
): { status: 401 | 403; body: ReturnType<typeof errorBody> } | null {
  if (!actor) {
    return { status: 401, body: errorBody("unauthorized", "sign in to call this module", "Call it through the Omegastar Zero server.") };
  }
  const missing = required.filter((permission) => !hasPermission(actor, permission));
  if (missing.length > 0) {
    return {
      status: 403,
      body: errorBody("forbidden", `this needs ${missing.join(", ")}`, "Ask an admin for the permission under Access."),
    };
  }
  return null;
}
