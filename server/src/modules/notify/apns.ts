// Apple push delivery over HTTP/2 with an ES256 provider token.

import { createECDH } from "node:crypto";
import { validateHeaderValue } from "node:http";
import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  connect,
  constants as http2Constants,
  sensitiveHeaders,
} from "node:http2";

import { BadScheme, compareUtf8, decodeBase64, logger, OmzError, parseJson, serde, settings, type Sql, string } from "../../core/index.ts";
import * as asn1js from "asn1js";
import { exportJWK, importPKCS8, SignJWT } from "jose";
import * as pkijs from "pkijs";
import { z } from "zod";

import * as crypto from "./crypto.ts";
import { type Environment, EnvironmentSchema } from "./model.ts";

const log = logger("omz_notify::apns");

/** Settings key of the Apple push configuration. */
export const CONFIG_SETTING = "notify.apns";
/** Settings key that replaces Apple's gateway URL, for a local mock. */
export const URL_SETTING = "notify.apns_url";
const PRODUCTION = "https://api.push.apple.com";
const SANDBOX = "https://api.sandbox.push.apple.com";
/** Apple accepts a provider token for an hour and refuses refreshes more often than every 20 minutes. */
const TOKEN_LIFETIME = 50 * 60;

// Stored configuration

/** The Apple push configuration as stored, with the `.p8` key sealed. Keys in serde field order. */
export interface Stored {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: Environment;
  key: string | null;
}

/** The Apple push configuration as admins see it; the key never leaves the server. */
export interface ApnsView {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: Environment;
  /** Whether a team id, key id and key are all set. */
  configured: boolean;
}

/** `Stored::default()`: empty ids, production, no key. */
export function defaultStored(): Stored {
  return { team_id: "", key_id: "", bundle_id: "", environment: "production", key: null };
}

/** `Stored::configured`: a team id, a key id and a key. */
export function configured(config: Stored): boolean {
  return config.team_id !== "" && config.key_id !== "" && config.key !== null;
}

/** `Stored::view`. */
export function view(config: Stored): ApnsView {
  return {
    team_id: config.team_id,
    key_id: config.key_id,
    bundle_id: config.bundle_id,
    environment: config.environment,
    configured: configured(config),
  };
}

/** serde's derive of `Stored`: unknown fields are ignored, `key` may be missing or null. */
const StoredSchema = serde(
  z.object({
    team_id: string(),
    key_id: string(),
    bundle_id: string(),
    environment: EnvironmentSchema,
    key: string().nullish(),
  }),
  { name: "Stored" },
);

export async function stored(pool: Sql): Promise<Stored> {
  const found = await settings.get(pool, CONFIG_SETTING, StoredSchema);
  if (found === undefined) {
    return defaultStored();
  }
  return {
    team_id: found.team_id,
    key_id: found.key_id,
    bundle_id: found.bundle_id,
    environment: found.environment,
    key: found.key ?? null,
  };
}

// Provider tokens

/** Signs APNs provider tokens with an Apple `.p8` key. */
export class Signer {
  private constructor(
    readonly teamId: string,
    readonly keyId: string,
    private readonly key: CryptoKey,
    /** The public point as its JWK `x` and `y`, which tells keys apart in the token cache. */
    readonly publicKey: string,
  ) {}

  /**
   * Reads a PEM PKCS#8 P-256 key, as Apple hands it out in the `.p8` file. Throws `invalid_apns_key`.
   * As v0.2.5 did: the lines, trimmed, without the BEGIN/END lines, joined, then strict base64 (no blanks inside).
   */
  static async load(teamId: string, keyId: string, pem: string): Promise<Signer> {
    const lines = pem.split(/\r?\n/).map((line) => line.trim());
    const body = lines.filter((line) => line !== "" && !line.startsWith("-----")).join("");
    try {
      requireRingKeyParts(decodeBase64(body));
      const key = await importPKCS8(`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, "ES256", {
        extractable: true,
      });
      if ((key.algorithm as { namedCurve?: string }).namedCurve !== "P-256") throw new Error("not a P-256 key");
      const { x, y } = await exportJWK(key);
      return new Signer(teamId, keyId, key, `${x}.${y}`);
    } catch (error) {
      throw badKey(error);
    }
  }

  /** The ES256 JWT Apple expects as `authorization: bearer`, issued at `issuedAt` (Unix seconds). */
  async signToken(issuedAt: number): Promise<string> {
    try {
      // `{iat, iss}` and `{alg, kid}`: the sorted keys serde_json's `json!` wrote.
      return await new SignJWT({ iat: issuedAt, iss: this.teamId })
        .setProtectedHeader({ alg: "ES256", kid: this.keyId })
        .sign(this.key);
    } catch (error) {
      throw badKey(error);
    }
  }
}

/**
 * The `ECPrivateKey` rules ring's `EcdsaKeyPair::from_pkcs8` added to what the import checks: a 32-byte scalar
 * (`InvalidComponent`), the public point present (`InvalidEncoding`) and equal to the one the scalar gives
 * (`InconsistentComponents`).
 */
export function requireRingKeyParts(der: Uint8Array): void {
  const info = pkijs.PrivateKeyInfo.fromBER(der);
  const inner = info.privateKey.valueBlock.valueHexView;
  const parsed = asn1js.fromBER(inner);
  if (parsed.offset !== inner.byteLength) throw new Error("the ECPrivateKey has trailing bytes");
  const names = { names: { privateKey: "scalar", publicKey: "point" } };
  const ec = asn1js.compareSchema(parsed.result, parsed.result, pkijs.ECPrivateKey.schema(names));
  if (!ec.verified) throw new Error("not an ECPrivateKey");
  const scalar = (ec.result.scalar as asn1js.OctetString).valueBlock.valueHexView;
  if (scalar.byteLength !== 32) throw new Error("the private scalar is not 32 bytes");
  const point = ec.result.point as asn1js.BitString | undefined;
  if (point === undefined) throw new Error("the public point is missing");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(scalar);
  if (point.valueBlock.unusedBits !== 0 || !Buffer.from(point.valueBlock.valueHexView).equals(ecdh.getPublicKey())) {
    throw new Error("the public point does not match the private key");
  }
}

interface Cached {
  issued_at: number;
  token: Promise<string>;
}

/** Tokens by team id, key id and public key of their [`Signer`]. */
const TOKENS = new Map<string, Cached>();

/** A provider token for `signer`, reused for 50 minutes while the team, key id and key stay the same. */
export function makeProviderToken(keySigner: Signer, now: number): Promise<string> {
  const key = JSON.stringify([keySigner.teamId, keySigner.keyId, keySigner.publicKey]);
  const cached = TOKENS.get(key);
  if (cached !== undefined && now - cached.issued_at < TOKEN_LIFETIME) {
    return cached.token;
  }
  // The promise is cached at once, so concurrent pushes share one token, as the Rust mutex made them.
  const token = keySigner.signToken(now);
  TOKENS.set(key, { issued_at: now, token });
  token.catch(() => {
    if (TOKENS.get(key)?.token === token) TOKENS.delete(key);
  });
  return token;
}

// Delivery

/** Apple's gateway for `environment`, or the configured override. */
export function gateway(overrideUrl: string | null | undefined, environment: Environment): string {
  if (overrideUrl !== null && overrideUrl !== undefined) {
    return overrideUrl.replace(/\/+$/, "");
  }
  return environment === "sandbox" ? SANDBOX : PRODUCTION;
}

/** How one device push went. */
export type Outcome =
  | { type: "sent" }
  /** Apple says the token is dead; the device is forgotten. */
  | { type: "gone"; status: number; reason: string }
  | { type: "failed"; status: number | null; reason: string };

/** `Outcome::Sent`, `Outcome::Gone { .. }` and `Outcome::Failed { .. }`, spelled as in the Rust code. */
export const Outcome = {
  Sent: { type: "sent" } as Outcome,
  Gone: (status: number, reason: string): Outcome => ({ type: "gone", status, reason }),
  Failed: (status: number | null, reason: string): Outcome => ({ type: "failed", status, reason }),
} as const;

/** Sorts Apple's answer: 200 sent, 410 or a bad token gone, anything else failed. */
export function outcome(status: number, body: string): Outcome {
  let reason = "";
  try {
    const value = parseJson(body);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const found = (value as Record<string, unknown>).reason;
      if (typeof found === "string") {
        reason = found;
      }
    }
  } catch {
    reason = "";
  }
  if (status === 200) {
    return Outcome.Sent;
  }
  if (status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "Unregistered"))) {
    return Outcome.Gone(status, reason);
  }
  return Outcome.Failed(status, reason);
}

/** One alert push to the device with `token`. */
export interface Push {
  base: string;
  token: string;
  topic: string;
  bearer: string;
  payload: unknown;
  /** Cancels the exchange, as dropping the Rust task did at the end of the process. */
  signal?: AbortSignal;
}

export async function send(http: ApnsClient, push: Push): Promise<Outcome> {
  // Invalid requests fail before connecting; the URL parser, header check or core client provides the error.
  const target = `${push.base}/3/device/${push.token}`;
  let url: URL;
  try {
    url = new URL(target);
  } catch (error) {
    return Outcome.Failed(null, errorText(error));
  }
  if (url.host === "") {
    return Outcome.Failed(null, new BadScheme(url.href).message);
  }
  // Rust sends a header value's UTF-8 bytes; Bun writes each character of a string as one byte.
  const headers = [
    ["authorization", utf8Bytes(`Bearer ${push.bearer}`)],
    ["apns-topic", utf8Bytes(push.topic)],
    ["apns-push-type", "alert"],
    ["apns-priority", "10"],
  ] as const;
  try {
    for (const [name, value] of headers) validateHeaderValue(name, value);
  } catch (error) {
    return Outcome.Failed(null, errorText(error));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Outcome.Failed(null, new BadScheme(url.href).message);
  }
  const body = Buffer.from(serdeJson(push.payload), "utf8");
  const answer = await http.post(url, headers, body, push.signal);
  if (answer.status === null) {
    return Outcome.Failed(null, errorText(answer.error));
  }
  return outcome(answer.status, answer.body);
}

/** A header value as its UTF-8 bytes, one character per byte. */
function utf8Bytes(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** reqwest's `connect_timeout`. */
const CONNECT_TIMEOUT_MS = 10_000;
/** reqwest's `timeout`: from the start of the request to the end of the response body. */
const REQUEST_TIMEOUT_MS = 15_000;
/** How long an idle connection stays open, as reqwest's pool keeps it. */
const IDLE_TIMEOUT_MS = 90_000;

/**
 * The HTTP/2 client every push goes through: one connection per gateway, reused, opened with prior knowledge
 * for `http://` (a local mock) and over TLS with ALPN `h2` for `https://`.
 */
export class ApnsClient {
  private readonly sessions = new Map<string, ClientHttp2Session>();

  /**
   * Status and body of one POST, or `status: null` and the transport's error when no answer came (connect,
   * protocol, timeout or `signal`). Header values go out as given, one byte per character.
   */
  async post(
    url: URL,
    headers: readonly (readonly [string, string])[],
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: string } | { status: null; error: unknown }> {
    // The whole exchange is cancelled after 15 seconds, as reqwest drops the request future.
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const deadline = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let session: ClientHttp2Session;
    try {
      session = await this.session(url.origin, deadline);
    } catch (error) {
      return { status: null, error };
    }
    const request: Record<string | symbol, string | string[]> = {
      [http2Constants.HTTP2_HEADER_METHOD]: "POST",
      [http2Constants.HTTP2_HEADER_PATH]: `${url.pathname}${url.search}`,
    };
    for (const [name, value] of headers) {
      request[name] = value;
    }
    request["content-type"] = "application/json";
    request.accept = "*/*";
    request["content-length"] = String(body.byteLength);
    request[sensitiveHeaders] = ["authorization"];
    let stream: ClientHttp2Stream;
    try {
      stream = session.request(request, { signal: deadline });
    } catch (error) {
      return { status: null, error };
    }
    return await new Promise((resolve) => {
      let status: number | null = null;
      let failure: unknown = null;
      const chunks: Buffer[] = [];
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (status === null) {
          const reset = new Error(`stream closed with code ${stream.rstCode ?? "unknown"}`);
          resolve({ status: null, error: failure ?? (deadline.aborted ? deadline.reason : reset) });
          return;
        }
        // Once Apple answered, a body that cannot be read is an empty one (`text().unwrap_or_default()`).
        resolve({ status, body: ok ? new TextDecoder().decode(Buffer.concat(chunks)) : "" });
      };
      stream.on("response", (answer) => {
        const code = answer[http2Constants.HTTP2_HEADER_STATUS];
        status = typeof code === "number" ? code : Number(code);
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => finish(true));
      stream.on("error", (error) => {
        failure = error;
        finish(false);
      });
      stream.on("close", () => finish(status !== null && stream.rstCode === http2Constants.NGHTTP2_NO_ERROR));
      stream.end(body);
    });
  }

  /** The open connection to `origin`, or a new one within the connect timeout. */
  private session(origin: string, deadline: AbortSignal): Promise<ClientHttp2Session> {
    const open = this.sessions.get(origin);
    if (open !== undefined && !open.closed && !open.destroyed) {
      return Promise.resolve(open);
    }
    this.sessions.delete(origin);
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]);
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const session = connect(origin);
      const abort = (): void => {
        session.destroy();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      const forget = (): void => {
        if (this.sessions.get(origin) === session) {
          this.sessions.delete(origin);
        }
      };
      session.once("connect", () => {
        signal.removeEventListener("abort", abort);
        session.unref();
        session.setTimeout(IDLE_TIMEOUT_MS, () => session.close());
        this.sessions.set(origin, session);
        resolve(session);
      });
      session.on("error", (error) => {
        signal.removeEventListener("abort", abort);
        forget();
        reject(error);
      });
      session.on("goaway", forget);
      session.on("close", forget);
    });
  }

  /** Closes every connection. */
  close(): void {
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
  }
}

let CLIENT: ApnsClient | null = null;

/** The HTTP/2 client every push goes through, built once. */
export function client(): ApnsClient {
  if (CLIENT === null) {
    CLIENT = new ApnsClient();
  }
  return CLIENT;
}

/** The sealed key, opened for signing; `null` while push is not configured. */
export async function signer(pool: Sql, config: Stored): Promise<Signer | null> {
  const sealed = config.key;
  if (sealed === null || !configured(config)) {
    return null;
  }
  const bytes = await crypto.open(pool, sealed);
  let pem: string;
  try {
    pem = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw badKey(error);
  }
  return await Signer.load(config.team_id, config.key_id, pem);
}

function badKey(source: unknown): OmzError {
  log.debug("cannot use the Apple push key", { error: source instanceof Error ? source.message : String(source) });
  return OmzError.domain(
    400,
    "invalid_apns_key",
    "the key is not an Apple push .p8 key",
    "Paste the whole AuthKey_XXXXXXXXXX.p8 file, including the BEGIN and END lines.",
  );
}

// JSON as serde_json writes a `Value`

/**
 * Serializes a `serde_json::Value` compactly with object keys in UTF-8 byte order, as in a `BTreeMap`.
 * Strings use serde_json escaping, which matches `JSON.stringify`. Core's `f64()` markers and raw JSON numbers
 * keep their text. Array-index-like keys sort as text here, unlike `jsonText(sortKeys(v))`.
 */
export function serdeJson(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return JSON.stringify(value) ?? "null";
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      return "null";
  }
  if (JSON.isRawJSON(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serdeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  if (typeof (record as { toJSON?: unknown }).toJSON === "function") {
    return serdeJson((record as { toJSON: () => unknown }).toJSON());
  }
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .toSorted(compareUtf8);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${serdeJson(record[key])}`).join(",")}}`;
}
