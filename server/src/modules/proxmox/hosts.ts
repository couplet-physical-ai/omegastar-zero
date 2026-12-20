// Adding hosts, by enrollment or by hand: the connection test, cluster discovery and the saved record.

import { z } from "zod";

import type { Executor, OmzError } from "../../core/index.ts";
import { probeCertificate } from "../../lib/profile/index.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { ProxmoxError } from "./error.ts";
import type { Live, Reach } from "./live.ts";
import type { Host, HostStatus, NodeCert } from "./model.ts";
import {
  Conn,
  type Member,
  PATIENT,
  PORT,
  Pve,
  type Token,
  type Version,
  VersionSchema,
  asError,
  MemberSchema,
  normalizeFingerprint,
  normalizeUrl,
} from "./pve.ts";
import type { Endpoint, HostRow, NewHost } from "./store.ts";

/** What a host says about itself through a working token. */
export interface Discovered {
  version: string;
  cluster: string | null;
  nodes: Member[];
}

export function discoveredNames(discovered: Discovered): string[] {
  return discovered.nodes.map((n) => n.name).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The node that answered. */
export function discoveredLocal(discovered: Discovered): string | null {
  return discovered.nodes.find((n) => n.local)?.name ?? null;
}

/** `signal` is the request's: a client that went away drops both reads, as axum dropped the handler. */
export async function discover(pve: Pve, signal?: AbortSignal): Promise<Discovered> {
  // `try_join!`: the first failure drops the other read.
  const first = new AbortController();
  const both = signal === undefined ? first.signal : AbortSignal.any([signal, first.signal]);
  let version: Version;
  let members: Member[];
  try {
    [version, members] = await Promise.all([
      pve.get(["version"], [], PATIENT, VersionSchema, both),
      pve.get(["cluster", "status"], [], PATIENT, z.array(MemberSchema), both),
    ]);
  } catch (error) {
    first.abort();
    throw error;
  }
  const cluster = members.find((m) => m.type === "cluster")?.name ?? null;
  return {
    version: version.version,
    cluster,
    nodes: members.filter((m) => m.type === "node"),
  };
}

/** The fingerprint to pin: the one given, else none for a certificate the system trusts, else the one first seen. */
export async function pinFor(url: URL, given: string | null, signal?: AbortSignal): Promise<string | null> {
  if (given !== null) {
    return normalizeFingerprint(given);
  }
  let certificate;
  try {
    certificate = await untilAborted(probeCertificate(url.href.replace(/\/+$/, "")), signal);
  } catch (source) {
    throw new ProxmoxError({ kind: "NoAnswer", url: url.href, source: asError(source) });
  }
  // `Certificate::Trusted` carries nothing; `Untrusted { fingerprint }` the leaf's SHA-256.
  const found = (certificate as { fingerprint?: unknown }).fingerprint;
  return typeof found === "string" ? found : null;
}

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);

/** `Ipv6Addr`'s text: WHATWG's compressed form, except an IPv4-mapped address ends in dotted IPv4. */
function ipv6Display(ip: string): string | null {
  if (!ip.includes(":") || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  const dotted = ip.lastIndexOf(":");
  const tail = ip.slice(dotted + 1);
  if (tail.includes(".") && !IPV4.test(tail)) return null;
  let host: string;
  try {
    host = new URL(`https://[${ip}]/`).hostname;
  } catch {
    return null;
  }
  const plain = host.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(plain);
  if (mapped) {
    const high = Number.parseInt(mapped[1] ?? "0", 16);
    const low = Number.parseInt(mapped[2] ?? "0", 16);
    return `::ffff:${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return plain;
}

function nodeUrl(ip: string): string | null {
  if (IPV4.test(ip)) {
    return `https://${ip}:${PORT}/`;
  }
  const v6 = ipv6Display(ip);
  return v6 === null ? null : `https://[${v6}]:${PORT}/`;
}

function maybeFingerprint(text: string): string | null {
  try {
    return normalizeFingerprint(text);
  } catch {
    return null;
  }
}

/** The cluster's other nodes, each pinned by its own certificate, for when the enrolled node does not answer. */
export function endpoints(
  nodes: readonly Member[],
  certs: readonly NodeCert[],
  primary: URL,
  primaryPin: string | null,
): Endpoint[] {
  return nodes.flatMap((member): Endpoint[] => {
    if (member.ip == null) return [];
    const url = nodeUrl(member.ip);
    if (url === null || url === primary.href) return [];
    let fingerprint: string | null = null;
    if (primaryPin !== null) {
      const cert = certs.find((c) => c.name === member.name);
      if (cert === undefined) return [];
      fingerprint = maybeFingerprint(cert.fingerprint);
      if (fingerprint === null) return [];
    }
    return [{ node: member.name, url, fingerprint }];
  });
}

/** A token, an address and a pin that work, ready to save. */
export interface Checked {
  url: URL;
  fingerprint: string | null;
  discovered: Discovered;
}

/**
 * `work`, given up when `signal` aborts (the probe takes no signal of its own; its own timeout ends it), as
 * axum dropped the handler's future with it.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

/**
 * Tries each URL in turn with the token and pin; the first that answers wins. `signal` is the request's: once
 * its client went away, no further URL is tried.
 */
export async function check(
  urls: readonly URL[],
  fingerprint: string | null,
  credentials: Token,
  signal?: AbortSignal,
): Promise<Checked> {
  let failure: ProxmoxError | null = null;
  for (const url of urls) {
    const pve = new Pve(url, fingerprint, credentials);
    try {
      const discovered = await discover(pve, signal);
      return { url, fingerprint, discovered };
    } catch (error) {
      if (
        signal?.aborted !== true &&
        error instanceof ProxmoxError &&
        (error.kind === "Unreachable" || error.kind === "FingerprintMismatch")
      ) {
        failure = error;
      } else {
        throw error;
      }
    }
  }
  throw failure ?? new ProxmoxError({ kind: "Unknown", what: "an address" });
}

/** The record of a checked host; `node` names it when it is not in a cluster. */
export async function record(
  sql: Executor,
  checked: Checked,
  credentials: Token,
  certs: readonly NodeCert[],
  addedBy: string | null,
): Promise<NewHost> {
  const discovered = checked.discovered;
  const name = discovered.cluster ?? discoveredLocal(discovered) ?? checked.url.hostname;
  return {
    name,
    url: checked.url.href,
    cluster: discovered.cluster,
    token_id: credentials.id,
    token_secret: await encrypt(sql, new TextEncoder().encode(credentials.secret)),
    fingerprint: checked.fingerprint,
    endpoints: endpoints(discovered.nodes, certs, checked.url, checked.fingerprint),
    nodes: discoveredNames(discovered),
    added_by: addedBy,
  };
}

/** The host's token, its secret opened. */
export async function token(sql: Executor, row: HostRow): Promise<Token> {
  const secret = await decrypt(sql, row.token_secret);
  return { id: row.token_id, secret: new TextDecoder("utf-8", { ignoreBOM: true }).decode(secret) };
}

/** The host's API: the enrolled address, then the cluster's other nodes. */
export async function connect(sql: Executor, row: HostRow): Promise<Conn> {
  let opened: Token;
  try {
    opened = await token(sql, row);
  } catch (source) {
    throw source instanceof ProxmoxError ? source : new ProxmoxError({ kind: "Core", source: source as OmzError });
  }
  const tries = [new Pve(normalizeUrl(row.url), row.fingerprint, opened)];
  for (const endpoint of row.endpoints.filter((e) => e.url !== row.url)) {
    tries.push(new Pve(normalizeUrl(endpoint.url), endpoint.fingerprint, opened));
  }
  return new Conn(tries);
}

/** `connect`, reusing the connection while the record is unchanged. */
export async function conn(live: Live, sql: Executor, row: HostRow): Promise<Conn> {
  const kept = live.conn(row.id, row.updated_at);
  if (kept !== null && kept !== undefined) {
    return kept;
  }
  const made = await connect(sql, row);
  live.keepConn(row.id, row.updated_at, made);
  return made;
}

/** The host as the API shows it, with how its last poll went. */
export function view(row: HostRow, reach: [Reach, string[]] | null): Host {
  let status: HostStatus;
  let lastError: string | null;
  let nodes: string[];
  if (reach !== null && reach[0].kind === "Ok") {
    [status, lastError, nodes] = ["ok", null, [...reach[1]]];
  } else if (reach !== null && reach[0].kind === "Unreachable") {
    [status, lastError, nodes] = ["unreachable", reach[0].error, [...row.nodes]];
  } else {
    [status, lastError, nodes] = ["pending", row.last_error, [...row.nodes]];
  }
  return {
    id: row.id,
    name: row.name,
    url: row.url.replace(/\/+$/, ""),
    cluster: row.cluster,
    nodes,
    token_id: row.token_id,
    fingerprint: row.fingerprint,
    status,
    last_error: lastError,
    added_by: row.added_by,
    added_at: row.added_at,
    last_seen: row.last_seen,
  };
}
