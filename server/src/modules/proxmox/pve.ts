// The Proxmox VE API client and the answers this module reads from it.
// A host's certificate is pinned by the SHA-256 of its leaf, so self-signed node certificates work.

import { STATUS_CODES } from "node:http";
import { gunzipSync } from "node:zlib";

import { z } from "zod";

import {
  deserializeJson,
  F64,
  fromValue,
  num,
  parseRustFloat,
  parseRustInt,
  readValue,
  serde,
  SerdeError,
  string,
  u64Exact,
  value as jsonValue,
} from "../../core/index.ts";
import { pinnedClient } from "../../lib/profile/index.ts";
import { ProxmoxError } from "./error.ts";

/** The port `pveproxy` listens on. */
export const PORT = 8006;
/** Reads in the 5-second loop, in milliseconds. */
export const QUICK = 4_000;
/** Reads someone waits for: history, tasks, logs, in milliseconds. */
export const PATIENT = 15_000;
/** `disks/list` runs `smartctl` on every disk, in milliseconds. */
export const SLOW = 45_000;

/** Percent-encodes a path segment: everything but ASCII letters, digits and `-._~`, as upper-case hex. */
function encodeSegment(part: string): string {
  return encodeURIComponent(part).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** An API token, `user@realm!name` and its secret. */
export interface Token {
  id: string;
  secret: string;
}

/** The `Authorization` header of a token. */
export function tokenHeader(token: Token): string {
  return `PVEAPIToken=${token.id}=${token.secret}`;
}

/** The reason `url::ParseError` would give for text `URL` refused. */
class UrlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

const EMPTY_HOST = "empty host";

function parseFailure(full: string): UrlParseError {
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(full)) {
    return new UrlParseError("relative URL without a base");
  }
  const rest = full.split("://").slice(1).join("://");
  const authority = rest.split(/[/?#\\]/)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return new UrlParseError("invalid IPv6 address");
    const port = hostPort.slice(close + 1);
    if (port !== "" && !/^:\d*$/.test(port)) return new UrlParseError("invalid port number");
    if (port.length > 1 && Number(port.slice(1)) > 65_535) return new UrlParseError("invalid port number");
    return new UrlParseError("invalid IPv6 address");
  }
  const colon = hostPort.indexOf(":");
  const host = colon < 0 ? hostPort : hostPort.slice(0, colon);
  const port = colon < 0 ? "" : hostPort.slice(colon + 1);
  if (host === "") return new UrlParseError(EMPTY_HOST);
  if (colon >= 0 && (!/^\d*$/.test(port) || Number(port) > 65_535)) {
    return new UrlParseError("invalid port number");
  }
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) return new UrlParseError("invalid IPv4 address");
  return new UrlParseError("invalid domain character");
}

/** `https://<host>:8006/` from what an admin typed: a URL, a host or `host:port`. */
export function normalizeUrl(text: string): URL {
  const trimmed = text.trim();
  const full = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  const invalid = (source: Error): ProxmoxError => new ProxmoxError({ kind: "Url", url: text, source });
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    throw invalid(parseFailure(full));
  }
  if (url.protocol !== "https:" || url.hostname === "") {
    throw invalid(new UrlParseError(EMPTY_HOST));
  }
  const afterScheme = full.indexOf("://");
  const authority = afterScheme < 0 ? "" : (full.slice(afterScheme + 3).split(/[/?#]/)[0] ?? "");
  if (url.port === "" && !authority.endsWith(":443")) {
    url.port = String(PORT);
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

/** Lowercase hex without colons, from `AB:CD:…` as `pvenode cert info` and `openssl` print it. */
export function normalizeFingerprint(text: string): string {
  const plain = text.trim().replaceAll(":", "").toLowerCase();
  if (/^[0-9a-f]{64}$/.test(plain)) {
    return plain;
  }
  throw new ProxmoxError({ kind: "Fingerprint" });
}

// Answers are read as serde read them in Rust: `serde_json::from_slice::<Envelope<T>>` through core's serde layer
// ([`deserializeJson`] without paths), each struct a zod schema. The `#[serde(default, deserialize_with =
// "lenient::*")]` fields are core custom-field hooks: missing is the default (the hook does not run), anything
// else, `null` included, goes through the hook as a `serde_json::Value`.

/** `Value::Number(number) => number.as_u64()`: `from_value::<u64>` reads exactly the numbers `as_u64` gives. */
function numberAsU64(value: unknown): bigint | null {
  try {
    return fromValue(U64, value);
  } catch (error) {
    if (error instanceof SerdeError) return null;
    throw error;
  }
}

const U64 = u64Exact();

/** Whether `value` is a `Value::Number` (a plain number, an `F64` or a raw integer). */
function isNumber(value: unknown): boolean {
  if (typeof value === "number" || typeof value === "bigint" || value instanceof F64) return true;
  return typeof value === "object" && value !== null && JSON.isRawJSON(value);
}

/** Numbers and flags as Proxmox writes them: flags as `0`/`1`, some numbers as strings. */
export const lenient = {
  /** `lenient::float`: a number (`as_f64`), or a string holding one (`str::trim` then `parse::<f64>`). */
  float(value: unknown): number | null {
    if (isNumber(value)) return num(value);
    if (typeof value === "string") {
      const parsed = parseRustFloat(value.trim(), "f64");
      return typeof parsed === "number" ? parsed : null;
    }
    return null;
  },

  /** `lenient::whole`: a non-negative whole number (`as_u64`: never a float), or a string holding one. */
  whole(value: unknown): bigint | null {
    if (isNumber(value)) return numberAsU64(value);
    if (typeof value === "string") {
      const parsed = parseRustInt(value.trim(), "u64");
      return typeof parsed === "bigint" ? parsed : null;
    }
    return null;
  },

  /** `lenient::u32`: [`lenient.whole`] when it fits a `u32`. */
  u32(value: unknown): number | null {
    const whole = lenient.whole(value);
    return whole !== null && whole <= 0xffff_ffffn ? Number(whole) : null;
  },

  /** `lenient::flag`. */
  flag(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (isNumber(value)) return num(value) !== 0;
    if (typeof value === "string") {
      const raw = value.trim();
      return raw === "1" || raw === "true" || raw === "yes";
    }
    return false;
  },
};

/** A `#[serde(default, deserialize_with = "lenient::…")]` field: missing is `fallback`, the rest goes to `read`. */
function lenientField<T>(read: (value: unknown) => T, fallback: T) {
  return serde(z.custom<T>(), { custom: read }).default(fallback as never) as unknown as z.ZodType<T>;
}

/** `lenient::f64` on an `Option<f64>`. */
const lenientF64 = () => lenientField<number | null>(lenient.float, null);
/** `lenient::u64` on an `Option<u64>`: exact past 2^53. */
const lenientU64 = () => lenientField<bigint | null>(lenient.whole, null);
/** `lenient::u32` on an `Option<u32>`. */
const lenientU32 = () => lenientField<number | null>(lenient.u32, null);
/** `lenient::flag` on a `bool`. */
const lenientFlag = () => lenientField<boolean>(lenient.flag, false);

/** One entry of `/cluster/resources`. */
export const ResourceSchema = serde(
  z.object({
    type: string(),
    node: string().nullish(),
    status: string().nullish(),
    name: string().nullish(),
    storage: string().nullish(),
    plugintype: string().nullish(),
    content: string().nullish(),
    tags: string().nullish(),
    vmid: lenientU32(),
    cpu: lenientF64(),
    maxcpu: lenientU32(),
    mem: lenientU64(),
    maxmem: lenientU64(),
    disk: lenientU64(),
    maxdisk: lenientU64(),
    netin: lenientU64(),
    netout: lenientU64(),
    uptime: lenientU64(),
    template: lenientFlag(),
    shared: lenientFlag(),
  }),
  { name: "Resource" },
);
export type Resource = z.output<typeof ResourceSchema>;

/** One entry of `/cluster/status`: the cluster itself, or a node. */
export const MemberSchema = serde(
  z.object({
    type: string(),
    name: string(),
    ip: string().nullish(),
    local: lenientFlag(),
    quorate: lenientFlag(),
  }),
  { name: "Member" },
);
export type Member = z.output<typeof MemberSchema>;

export const UsageSchema = serde(z.object({ used: lenientU64(), total: lenientU64() }), { name: "Usage" });
export type Usage = z.output<typeof UsageSchema>;

/** `Usage::default()`. */
function usageDefault(): Usage {
  return { used: null, total: null };
}

export const CpuInfoSchema = serde(z.object({ cpus: lenientU32() }), { name: "CpuInfo" });
export type CpuInfo = z.output<typeof CpuInfoSchema>;

export const KernelSchema = serde(z.object({ release: string().nullish() }), { name: "Kernel" });
export type Kernel = z.output<typeof KernelSchema>;

/** `/nodes/{node}/status`. */
export const NodeStatusSchema = serde(
  z.object({
    cpu: lenientF64(),
    cpuinfo: CpuInfoSchema.default(() => ({ cpus: null })),
    loadavg: z.array(jsonValue()).default(() => []),
    memory: UsageSchema.default(usageDefault),
    swap: UsageSchema.default(usageDefault),
    rootfs: UsageSchema.default(usageDefault),
    uptime: lenientU64(),
    pveversion: string().nullish(),
    kversion: string().nullish(),
    "current-kernel": KernelSchema.default(() => ({})),
  }),
  { name: "NodeStatus" },
);
export type NodeStatus = z.output<typeof NodeStatusSchema>;

/** One task of `/cluster/tasks` or `/nodes/{node}/tasks`. */
export const TaskEntrySchema = serde(
  z.object({
    upid: string(),
    node: string(),
    type: string(),
    id: string().default(""),
    user: string().default(""),
    status: string().nullish(),
    starttime: lenientU64(),
    endtime: lenientU64(),
  }),
  { name: "TaskEntry" },
);
export type TaskEntry = z.output<typeof TaskEntrySchema>;

/** One line of a task log. */
export const LogLineSchema = serde(z.object({ t: string().default("") }), { name: "LogLine" });
export type LogLine = z.output<typeof LogLineSchema>;

/** One entry of `/cluster/log`. */
export const ClusterLogEntrySchema = serde(
  z.object({
    time: lenientU64(),
    node: string().default(""),
    tag: string().default(""),
    pid: lenientU64(),
    msg: string().default(""),
  }),
  { name: "ClusterLogEntry" },
);
export type ClusterLogEntry = z.output<typeof ClusterLogEntrySchema>;

/** One disk of `/nodes/{node}/disks/list`. */
export const DiskEntrySchema = serde(
  z.object({
    devpath: string(),
    model: string().nullish(),
    serial: string().nullish(),
    type: string().nullish(),
    size: lenientU64(),
    health: string().nullish(),
    wearout: lenientU32(),
    used: string().nullish(),
  }),
  { name: "DiskEntry" },
);
export type DiskEntry = z.output<typeof DiskEntrySchema>;

/** One pool of `/nodes/{node}/disks/zfs`. */
export const PoolEntrySchema = serde(
  z.object({
    name: string(),
    health: string().nullish(),
    size: lenientU64(),
    alloc: lenientU64(),
    free: lenientU64(),
    frag: lenientU64(),
  }),
  { name: "PoolEntry" },
);
export type PoolEntry = z.output<typeof PoolEntrySchema>;

/** One entry of `/cluster/ha/status/current`. */
export const HaEntrySchema = serde(
  z.object({
    id: string(),
    type: string().nullish(),
    node: string().nullish(),
    status: string().nullish(),
    state: string().nullish(),
    sid: string().nullish(),
  }),
  { name: "HaEntry" },
);
export type HaEntry = z.output<typeof HaEntrySchema>;

/** `/version`. */
export const VersionSchema = serde(z.object({ version: string() }), { name: "Version" });
export type Version = z.output<typeof VersionSchema>;

/** `Vec<Map<String, Value>>`: RRD points as Proxmox returns them. */
export const PointsSchema = z.array(z.record(z.string(), jsonValue()));

/** `serde_json::Value`: what a read without a schema answers. */
const VALUE = jsonValue();

/** `serde_json::from_value::<T>`: the fixtures and tests read a `data` this way. */
export function decode<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  return fromValue(schema, data);
}

/** `Envelope<T>`, one per schema. */
const envelopes = new WeakMap<z.ZodType, z.ZodType>();

function envelopeOf(schema: z.ZodType): z.ZodType {
  let envelope = envelopes.get(schema);
  if (envelope === undefined) {
    envelope = serde(z.object({ data: schema }), { name: "Envelope" });
    envelopes.set(schema, envelope);
  }
  return envelope;
}

/** A thrown value as an `Error`, for a variant's `source`. */
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** What `pinnedClient` gives: a fetch that checks the host's certificate. */
interface HttpClient {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** The pinned client as a fetch, whether `pinnedClient` gives a fetch function or an object with one. */
function clientOf(made: unknown): HttpClient {
  if (typeof made === "function") {
    const call = made as (url: string, init?: RequestInit) => Promise<Response>;
    return { fetch: (url, init) => call(url, init) };
  }
  const client = made as HttpClient;
  return { fetch: (url, init) => client.fetch(url, init) };
}

/** One host's API. */
export class Pve {
  readonly #http: HttpClient;
  readonly #base: URL;
  readonly #auth: string;

  /** A client that accepts only the certificate with `fingerprint`, or one the system trusts without it. */
  constructor(base: URL, fingerprint: string | null, token: Token) {
    let http: HttpClient;
    try {
      http = clientOf(pinnedClient(fingerprint === "" ? null : fingerprint));
    } catch (source) {
      throw new ProxmoxError({ kind: "Client", source: asError(source) });
    }
    this.#http = http;
    this.#base = new URL(base.href);
    this.#auth = tokenHeader(token);
  }

  /**
   * `GET /api2/json/<path…>`: the `data` of the answer. `wait` bounds the request; `signal` cancels it early,
   * as dropping the Rust future did.
   */
  async get<S extends z.ZodType = typeof VALUE>(
    path: readonly string[],
    query: ReadonlyArray<readonly [string, string]>,
    wait: number,
    schema?: S,
    signal?: AbortSignal,
  ): Promise<z.output<S>> {
    const encoded = path.map(encodeSegment).join("/");
    let target = `${this.#base.href}api2/json/${encoded}`;
    if (query.length > 0) {
      target += `?${new URLSearchParams(query.map(([k, v]): [string, string] => [k, v])).toString()}`;
    }
    const timeout = AbortSignal.timeout(wait);
    let raw: Uint8Array;
    let status: number;
    let reason: string | null;
    let gzipped: boolean;
    try {
      const answer = await this.#http.fetch(target, {
        method: "GET",
        headers: { authorization: this.#auth },
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        decompress: false,
      } as RequestInit);
      status = answer.status;
      reason = reasonPhrase(status, answer.statusText);
      gzipped = (answer.headers.get("content-encoding") ?? "").toLowerCase() === "gzip";
      raw = new Uint8Array(await answer.arrayBuffer());
    } catch (source) {
      throw transport(this.#base, source);
    }
    let body = raw;
    if (gzipped && raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        body = new Uint8Array(gunzipSync(raw));
      } catch (source) {
        throw new ProxmoxError({ kind: "Gzip", path: path.join("/"), source: asError(source) });
      }
    }
    if (status < 200 || status > 299) {
      throw refused(status, body, reason);
    }
    try {
      // `serde_json::from_slice::<Envelope<T>>`: serde's texts with their line and column.
      const envelope = deserializeJson(body, envelopeOf(schema ?? VALUE), { paths: false }) as { data: z.output<S> };
      return envelope.data;
    } catch (source) {
      throw new ProxmoxError({ kind: "Decode", path: path.join("/"), source: asError(source) });
    }
  }
}

/** A cluster's API: the enrolled node first, then the other nodes when it does not answer. */
export class Conn {
  readonly #tries: Pve[];
  #preferred = 0;

  constructor(tries: Pve[]) {
    this.#tries = tries;
  }

  /** `Pve#get` on the node that answered last, then on the others while none can be reached. */
  async get<S extends z.ZodType = typeof VALUE>(
    path: readonly string[],
    query: ReadonlyArray<readonly [string, string]>,
    wait: number,
    schema?: S,
    signal?: AbortSignal,
  ): Promise<z.output<S>> {
    const count = this.#tries.length;
    const first = this.#preferred;
    let last: ProxmoxError | null = null;
    for (let step = 0; step < count; step += 1) {
      const index = (first + step) % count;
      const pve = this.#tries[index];
      if (pve === undefined) continue;
      try {
        const found = await pve.get(path, query, wait, schema, signal);
        this.#preferred = index;
        return found;
      } catch (error) {
        // A cancelled read stops here, as the dropped Rust future tried no other node.
        if (error instanceof ProxmoxError && error.kind === "Unreachable" && signal?.aborted !== true) {
          last = error;
        } else {
          throw error;
        }
      }
    }
    throw last ?? new ProxmoxError({ kind: "Unknown", what: "an address" });
  }
}

/** hyper's `ReasonPhrase`: the status line's phrase, kept only when it is not the code's canonical one. */
function reasonPhrase(status: number, statusText: string): string | null {
  return statusText === STATUS_CODES[status] ? null : statusText;
}

/** The error for a refused request: the message in the body, else the reason Proxmox put in the status line. */
export function refused(status: number, body: Uint8Array, reason: string | null): ProxmoxError {
  // `String::from_utf8_lossy`: a leading BOM kept.
  const lossy = new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
  // `serde_json::from_slice::<Value>(body).ok()`, then `value.get("message")`.
  let parsed: unknown = null;
  try {
    parsed = readValue(body);
  } catch {
    parsed = null;
  }
  const inner =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && !(parsed instanceof F64) && !JSON.isRawJSON(parsed)
      ? (parsed as Record<string, unknown>).message
      : undefined;
  let message = typeof inner === "string" ? inner.trim() : lossy.trim();
  if (message === "" || message === '{"data":null}') {
    const trimmed = reason === null ? "" : reason.trim();
    message = trimmed === "" ? "no reason given" : trimmed;
  }
  if (status === 401 || status === 403) {
    return new ProxmoxError({ kind: "TokenInvalid", status, message });
  }
  return new ProxmoxError({ kind: "Pve", status, message });
}

function transport(base: URL, source: unknown): ProxmoxError {
  const url = base.href.replace(/\/+$/, "");
  if (rejectedCertificate(source)) {
    return new ProxmoxError({ kind: "FingerprintMismatch", url, source: asError(source) });
  }
  return new ProxmoxError({ kind: "Unreachable", url, source: asError(source) });
}

/** TLS codes for a certificate the client refused, as BoringSSL and Node name them. */
const CERT_CODE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|UNABLE_TO_DECRYPT|UNABLE_TO_DECODE_ISSUER|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED|FINGERPRINT|PIN/;

/** Whether TLS refused the host's certificate somewhere down the chain of `error`. */
export function rejectedCertificate(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && CERT_CODE.test(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
