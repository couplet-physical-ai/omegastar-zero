//! The server certificate. A pinned one (self-signed, or `tls_cert`) answers connections by address.
//! With a domain, each of its names gets a certificate from the ACME authority (Let's Encrypt),
//! or from the certificate an admin uploaded when it covers the name.
//!
//! rustls' `ResolvesServerCert` maps to [`CertResolver.resolve`].
//! The Bun listener uses [`CertResolver.sniTable`], refreshed by [`CertResolver.onChange`].
//! It delegates TLS-ALPN-01 hello handling to [`CertResolver.answerAcme`].
//! `@peculiar/x509` reads PEM and certificates through `x509.ts`; `node:crypto` reads keys.
//! Glue code preserves rustls and webpki checks for uploaded or configured pairs.

import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import fs from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";

import {
  compareUtf8,
  type Config,
  dbg,
  type IpAddr,
  logger,
  nowTimestamp,
  parseIpAddr,
  timestampFromMicros,
  timestampMicros,
} from "../../core/index.ts";
import {
  type AcmeCache,
  AcmeConfig,
  type AcmeEvent,
  type AcmeResolver,
  type AcmeState,
  type ClientHello,
  DirCache,
  isTlsAlpnChallenge,
  serveTlsAlpnChallenge,
} from "./acme.ts";
import { SetupError, TlsError } from "./error.ts";
import { readText, writePrivate } from "./files.ts";
import {
  type AltName,
  Certificate,
  certificatePem,
  createSimpleSelfSigned,
  type KeyPair,
  type Pem,
  PemError,
  pemBlocks,
} from "./x509.ts";

const log = logger("omz_setup::tls");

const ACME_ALPN = "acme-tls/1";
const CUSTOM_CERT = "custom-cert.pem";
const CUSTOM_KEY = "custom-key.pem";

/// The ALPN protocols the server offers, in order (`ServerConfig::alpn_protocols`).
export const ALPN_PROTOCOLS: readonly string[] = ["h2", "http/1.1", ACME_ALPN];

/// The value [`ServerTls.serverConfig`] gives the listener.
/// It contains the pinned pair for connections without a matching name, the per-name resolver, and the ALPN
/// protocols to offer.
/// `fallback` always reads the current pinned pair, so a rotation takes effect immediately.
export interface ServerTlsConfig {
  readonly fallback: KeyPair;
  readonly resolver: CertResolver;
  readonly alpnProtocols: readonly string[];
}

/// The server's TLS identity.
export class ServerTls {
  readonly #resolver: CertResolver;

  constructor(resolver: CertResolver) {
    this.#resolver = resolver;
  }

  /// SHA-256 of the pinned leaf certificate's DER, lowercase hex: what clients pin.
  fingerprint(): string {
    return this.#resolver.own.fingerprint;
  }

  /// The listener's TLS configuration. Throws `SetupError` where rustls refused to build one.
  serverConfig(): ServerTlsConfig {
    const resolver = this.#resolver;
    return {
      get fallback(): KeyPair {
        return resolver.ownKey();
      },
      resolver,
      alpnProtocols: ALPN_PROTOCOLS,
    };
  }

  resolver(): CertResolver {
    return this.#resolver;
  }
}

/// Where a certificate comes from.
/// `self_signed`: made by the server for its addresses; clients pin it.
/// `acme`: issued by the ACME authority, Let's Encrypt unless configured otherwise.
/// `custom`: given by an admin: uploaded, or `tls_cert` in `server.toml`.
export type Source = "self_signed" | "acme" | "custom";
export const SOURCES: readonly Source[] = ["self_signed", "acme", "custom"];

/// What a certificate says about itself (serialized as is: `source`, `names`, `issuer`, `not_after`).
export interface CertInfo {
  source: Source;
  /// DNS names and addresses it covers.
  names: string[];
  /// The issuer's common name, or its whole name when it has none.
  issuer: string;
  /// chrono's `DateTime<Utc>` text, whole seconds: `2090-01-01T00:00:00Z`.
  not_after: string;
}

/// The methods of `CertInfo`.
export const CertInfo = {
  /// Reads the leaf certificate `der`.
  /// Returns DNS names and addresses from its subject alternative names. If none are found, it uses the subject's
  /// common names.
  /// Returns the issuer's first common name, or its full name as rendered by the library.
  /// Parsing ignores trailing bytes. Serving the certificate rejects them.
  parse(source: Source, der: Uint8Array): CertInfo {
    let cert: Certificate;
    let notAfterMs: number;
    try {
      cert = Certificate.first(der);
      notAfterMs = cert.notAfter.getTime();
    } catch (error) {
      throw invalidCertificate(`the certificate does not parse: ${errorText(error)}`);
    }
    const covered = (cert.altNames() ?? []).flatMap((name) => sanText(name) ?? []);
    if (covered.length === 0) covered.push(...cert.commonNames("subject").map((name) => name.toLowerCase()));
    const issuer = cert.commonNames("issuer")[0] ?? cert.issuerName.toString();
    const notAfter = fromTimestamp(Math.floor(notAfterMs / 1000));
    if (notAfter === undefined) throw invalidCertificate("the certificate's expiry is out of range");
    return { source, names: covered, issuer, not_after: notAfter };
  },

  /// Whether the certificate covers `name`, directly or by a one-label wildcard.
  covers(info: CertInfo, name: string): boolean {
    const wanted = name.toLowerCase();
    return info.names.some((covered) => {
      if (covered === wanted) return true;
      if (!covered.startsWith("*.")) return false;
      const parent = covered.slice(2);
      const dot = wanted.indexOf(".");
      if (dot === -1) return false;
      return dot > 0 && wanted.slice(dot + 1) === parent;
    });
  },

  /// Whether `not_after` has passed.
  expired(info: CertInfo): boolean {
    return timestampMicros(info.not_after) <= timestampMicros(nowTimestamp());
  },
} as const;

function invalidCertificate(message: string): SetupError {
  return new SetupError({ kind: "Invalid", code: "invalid_certificate", message });
}

/// chrono's `DateTime::from_timestamp(secs, 0)` as serde writes it; none outside chrono's range (years
/// -262143 to 262142, far beyond the four-digit years X.509 can hold).
function fromTimestamp(seconds: number): string | undefined {
  if (!Number.isSafeInteger(seconds)) return undefined;
  return timestampFromMicros(BigInt(seconds) * 1_000_000n);
}

/// chrono's `to_rfc3339()` of a whole-second UTC instant: `2090-01-01T00:00:00+00:00`.
export function toRfc3339(timestamp: string): string {
  return timestamp.endsWith("Z") ? `${timestamp.slice(0, -1)}+00:00` : timestamp;
}

/// A lowercased DNS subject alternative name or an address formatted as Rust's `IpAddr` prints it.
/// Returns none for an address field that is not one 4- or 16-byte address.
function sanText(name: AltName): string | undefined {
  if (name.kind === "dns") return name.value.toLowerCase();
  return parseIpAddr(name.value) ?? undefined;
}

/// Certificate status for one name.
/// `issuing`: the authority is issuing it; the pinned certificate answers meanwhile.
/// `active`: served while valid or covered by the uploaded certificate.
/// `error`: the last attempt failed; retries use longer pauses.
export type CertStatus = "issuing" | "active" | "error";
export const CERT_STATUSES: readonly CertStatus[] = ["issuing", "active", "error"];

/// The certificate state of one DNS name.
export interface NameCert {
  status: CertStatus;
  certificate: CertInfo | undefined;
  error: string | undefined;
}

function cloneInfo(info: CertInfo): CertInfo {
  return { source: info.source, names: [...info.names], issuer: info.issuer, not_after: info.not_after };
}

/// What the ACME task of one name has seen.
export class Seen {
  issued: CertInfo | undefined = undefined;
  error: string | undefined = undefined;

  constructor(issued?: CertInfo, error?: string) {
    this.issued = issued;
    this.error = error;
  }

  view(): NameCert {
    const active = this.issued !== undefined && !CertInfo.expired(this.issued);
    const status: CertStatus = active ? "active" : this.error !== undefined ? "error" : "issuing";
    return {
      status,
      certificate: this.issued === undefined ? undefined : cloneInfo(this.issued),
      error: this.error,
    };
  }
}

/// The ACME cache in `data_dir/acme`, noting each certificate it loads or stores.
export class Watched implements AcmeCache {
  readonly dir: AcmeCache;
  readonly seen: Seen;
  readonly #changed: () => void;

  constructor(dir: AcmeCache, seen: Seen, changed: () => void = () => {}) {
    this.dir = dir;
    this.seen = seen;
    this.#changed = changed;
  }

  note(pem: Uint8Array): void {
    try {
      this.seen.issued = issuedInfo(pem);
    } catch (error) {
      log.warn("cannot read an issued certificate", { error: chainText(error) });
      return;
    }
    this.#changed();
  }

  async loadCert(domains: string[], directoryUrl: string): Promise<Uint8Array | undefined> {
    const pem = await this.dir.loadCert(domains, directoryUrl);
    if (pem !== undefined) this.note(pem);
    return pem;
  }

  async storeCert(domains: string[], directoryUrl: string, cert: Uint8Array): Promise<void> {
    this.note(cert);
    await this.dir.storeCert(domains, directoryUrl, cert);
  }

  loadAccount(contact: string[], directoryUrl: string): Promise<Uint8Array | undefined> {
    return this.dir.loadAccount(contact, directoryUrl);
  }

  storeAccount(contact: string[], directoryUrl: string, account: Uint8Array): Promise<void> {
    return this.dir.storeAccount(contact, directoryUrl, account);
  }
}

/// The leaf of an issued certificate as the ACME cache keeps it: the key and the chain in PEM.
function issuedInfo(pem: Uint8Array): CertInfo {
  let leaf: Uint8Array | undefined;
  try {
    leaf = certificates(pemBlocks(new TextDecoder().decode(pem)))[0];
  } catch {
    leaf = undefined;
  }
  if (leaf === undefined) {
    throw new SetupError({
      kind: "Invalid",
      code: "invalid_certificate",
      message: "the issued certificate holds no PEM certificate",
    });
  }
  return CertInfo.parse("acme", leaf);
}

/// `error.chain()` of a `SetupError`, else its message.
function chainText(error: unknown): string {
  if (error instanceof SetupError) return error.chain();
  return error instanceof Error ? error.message : String(error);
}

/// The ACME authority and where its account and certificates are kept.
export class Authority {
  constructor(
    readonly directory: string,
    readonly contact: string | undefined,
    /// Trusts only the configured root, for a private or test authority: its certificates in PEM.
    readonly client: string | undefined,
    readonly cache: string,
  ) {}

  static fromConfig(config: Config): Authority {
    const root = config.acme.caRoot;
    const client = root === undefined ? undefined : rootClient(root);
    return new Authority(config.acme.directoryUrl(), config.acme.contact, client, join(config.dataDir, "acme"));
  }
}

/// The client TLS roots of a private authority: every certificate in `root`, each of which must parse, as PEM
/// for [`AcmeConfig.caRoot`].
export function rootClient(root: string): string {
  const roots = certificates(pemFile(root));
  for (const cert of roots) {
    try {
      trustAnchor(cert);
    } catch (error) {
      if (error instanceof TlsError) throw new SetupError({ kind: "Tls", source: error });
      throw error;
    }
  }
  return roots.map(certificatePem).join("");
}

/// The certificate task of one name. `drop()` stops it, as dropping the Rust value aborted its task.
export class Issuer {
  readonly resolver: AcmeResolver;
  readonly seen: Seen;
  #task: AbortController | undefined;

  constructor(resolver: AcmeResolver, seen: Seen, task: AbortController | undefined) {
    this.resolver = resolver;
    this.seen = seen;
    this.#task = task;
  }

  drop(): void {
    const task = this.#task;
    this.#task = undefined;
    task?.abort();
  }
}

/// An uploaded certificate with its key.
export class Custom {
  readonly key: KeyPair;
  readonly info: CertInfo;

  constructor(key: KeyPair, info: CertInfo) {
    this.key = key;
    this.info = info;
  }
}

/// What the resolver serves besides the pinned certificate.
export class Names {
  domain: string | undefined = undefined;
  prefixes: string[] = [];
  custom: Custom | undefined = undefined;
  readonly issuers = new Map<string, Issuer>();

  /// The domain and `<prefix>.<domain>` for each prefix, sorted.
  wanted(): string[] {
    const domain = this.domain;
    if (domain === undefined) return [];
    const all = [domain, ...this.prefixes.map((prefix) => `${prefix}.${domain}`)];
    return sortDedup(all);
  }

  /// The names with an issuer, in byte order (the Rust `BTreeMap`'s order).
  issuerNames(): string[] {
    return [...this.issuers.keys()].toSorted(compareUtf8);
  }
}

/// `sort()` then `dedup()` in Rust's byte order.
function sortDedup(values: string[]): string[] {
  const sorted = values.toSorted(compareUtf8);
  return sorted.filter((value, index) => index === 0 || sorted[index - 1] !== value);
}

/// The pinned certificate, which connections by address get.
export interface Own {
  key: KeyPair;
  info: CertInfo;
  fingerprint: string;
}

/// One SNI entry of [`CertResolver.sniTable`].
export interface SniEntry {
  serverName: string;
  cert: string;
  key: string;
}

/// rustls' fatal `access_denied` alert, sent when no certificate resolves for a hello.
const ACCESS_DENIED_ALERT = Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x31);
/// rustls' fatal `illegal_parameter` alert, sent for an SNI extension without one valid DNS name.
const ILLEGAL_PARAMETER_ALERT = Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x2f);

/// Picks the certificate per connection by the name the client asked for (SNI).
/// The uploaded certificate wins when it covers the name, else the one issued for it, else the pinned one.
/// Connections without a name get the pinned one.
export class CertResolver {
  #own: Own;
  readonly #authority: Authority;
  readonly #names = new Names();
  readonly #listeners = new Set<() => void>();

  constructor(pinned: Own, authority: Authority) {
    this.#own = pinned;
    this.#authority = authority;
  }

  /// The pinned certificate with its fingerprint.
  get own(): Own {
    return this.#own;
  }

  /// Replaces the pinned certificate; served from the next connection on.
  replaceOwn(pinned: Own): void {
    this.#own = pinned;
    this.#changed();
  }

  /// Implements `ResolvesServerCert::resolve`.
  /// Returns the pair for a hello with `serverName` and `alpn`. An absent name or address uses connection-by-address
  /// behavior.
  /// TLS-ALPN-01 hellos get the name's challenge certificate when one resolves.
  /// Other hellos use the uploaded certificate when it covers the name, then the issued certificate, or the pinned pair.
  resolve(serverName: string | undefined, alpn: readonly string[]): KeyPair | undefined {
    const name = sniName(serverName);
    const state = this.#names;
    const issuer = name === undefined ? undefined : state.issuers.get(name)?.resolver;
    if (isTlsAlpnChallenge(alpn)) {
      return issuer?.resolve(name, alpn);
    }
    if (name !== undefined && state.custom !== undefined && CertInfo.covers(state.custom.info, name)) {
      return state.custom.key;
    }
    return issuer?.resolve(name, alpn) ?? this.ownKey();
  }

  ownKey(): KeyPair {
    return this.#own.key;
  }

  /// The domain whose names get certificates from the ACME authority (which needs port 443 open to it), or none.
  /// Starts and stops the ACME tasks to match; takes effect for the next connection.
  setDomain(domain: string | undefined): void {
    this.#names.domain = domain;
    this.#refresh();
  }

  /// The service host prefixes: each gets a certificate for `<prefix>.<domain>` while there is a domain.
  setPrefixes(prefixes: string[]): void {
    this.#names.prefixes = sortDedup(prefixes);
    this.#refresh();
  }

  /// The uploaded certificate, or none. Names it covers need no ACME certificate.
  setCustom(custom: Custom | undefined): void {
    this.#names.custom = custom;
    this.#refresh();
  }

  domain(): string | undefined {
    return this.#names.domain;
  }

  custom(): CertInfo | undefined {
    const custom = this.#names.custom;
    return custom === undefined ? undefined : cloneInfo(custom.info);
  }

  /// The pinned certificate, which answers connections by address.
  ownInfo(): CertInfo {
    return cloneInfo(this.#own.info);
  }

  /// The names with an ACME task, sorted.
  acmeNames(): string[] {
    return this.#names.issuerNames();
  }

  /// The certificate state of `name`.
  nameCert(name: string): NameCert {
    const state = this.#names;
    const custom = state.custom;
    if (custom !== undefined && CertInfo.covers(custom.info, name)) {
      const expired = CertInfo.expired(custom.info);
      return {
        status: expired ? "error" : "active",
        certificate: cloneInfo(custom.info),
        error: expired ? "the uploaded certificate has expired" : undefined,
      };
    }
    const issuer = state.issuers.get(name.toLowerCase());
    if (issuer !== undefined) return issuer.seen.view();
    return { status: "error", certificate: undefined, error: `${name} has no certificate task` };
  }

  /// Starts an ACME task for each wanted name that the uploaded certificate does not cover; stops the rest.
  #refresh(): void {
    const state = this.#names;
    const custom = state.custom;
    const wanted = state.wanted().filter((name) => !(custom !== undefined && CertInfo.covers(custom.info, name)));
    for (const [name, issuer] of state.issuers) {
      if (!wanted.includes(name)) {
        state.issuers.delete(name);
        issuer.drop();
      }
    }
    for (const name of wanted) {
      if (!state.issuers.has(name)) {
        state.issuers.set(name, startIssuer(this.#authority, name, () => this.#changed()));
      }
    }
    this.#changed();
  }

  /// Test-only in Rust: an issuer for `name` with `resolver` and what it has issued.
  setIssuer(name: string, resolver: AcmeResolver, issued: CertInfo | undefined): void {
    const old = this.#names.issuers.get(name);
    this.#names.issuers.set(name, new Issuer(resolver, new Seen(issued, undefined), undefined));
    old?.drop();
    this.#changed();
  }

  /// SNI table for the Bun TLS listener. The pinned pair is the fallback.
  /// Entries map names to the pairs [`resolve`] selects for non-`acme-tls/1` hellos.
  /// They include uploaded certificate DNS names (including wildcards), wanted names it covers, and issued names.
  sniTable(): { fallback: KeyPair; names: SniEntry[] } {
    const state = this.#names;
    const entries: SniEntry[] = [];
    const listed = new Set<string>();
    const add = (serverName: string, pair: KeyPair): void => {
      if (listed.has(serverName)) return;
      listed.add(serverName);
      entries.push({ serverName, cert: pair.cert, key: pair.key });
    };
    const custom = state.custom;
    if (custom !== undefined) {
      for (const name of custom.info.names) {
        if (parseIpAddr(name) === null) add(name, custom.key);
      }
      for (const name of state.wanted()) {
        if (CertInfo.covers(custom.info, name)) add(name, custom.key);
      }
    }
    for (const name of state.issuerNames()) {
      if (custom !== undefined && CertInfo.covers(custom.info, name)) continue;
      const pair = state.issuers.get(name)?.resolver.resolve(name, []);
      if (pair !== undefined) add(name, pair);
    }
    return { fallback: this.ownKey(), names: entries };
  }

  /// Calls `listener` whenever [`sniTable`] may have changed; answers the function that stops it.
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /// Handles a TLS-ALPN-01 connection using its first bytes (`first`) and parsed hello (`hello`).
  /// Serves the challenge certificate for its name.
  /// A refusal matches rustls: fatal `illegal_parameter` for invalid SNI or fatal `access_denied` when no certificate resolves.
  /// Returns false for other hellos and leaves the socket alone.
  answerAcme(raw: Socket, first: Buffer, hello: ClientHello): boolean {
    if (!isTlsAlpnChallenge(hello.alpn)) return false;
    if (hello.invalidServerName === true) {
      refuse(raw, ILLEGAL_PARAMETER_ALERT);
      return true;
    }
    const pair = this.resolve(hello.serverName, hello.alpn);
    if (pair !== undefined) {
      serveTlsAlpnChallenge(raw, first, pair);
      return true;
    }
    refuse(raw, ACCESS_DENIED_ALERT);
    return true;
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        log.warn("a certificate change listener failed", { error: chainText(error) });
      }
    }
  }
}

/// The name rustls hands the resolver: the SNI host name lowercased; none for no SNI or an address.
function sniName(serverName: string | undefined): string | undefined {
  if (serverName === undefined || parseIpAddr(serverName) !== null) return undefined;
  return serverName.toLowerCase();
}

/// Starts getting and renewing the certificate for `name` with TLS-ALPN-01.
function startIssuer(authority: Authority, name: string, changed: () => void): Issuer {
  privateDir(authority.cache);
  const seen = new Seen();
  const cache = new Watched(new DirCache(authority.cache), seen, changed);
  const state = acmeConfig(authority, name).cache(cache).state();
  const resolver = state.resolver();
  log.info("asking for a certificate", { name, directory: authority.directory });
  const task = new AbortController();
  void follow(state, seen, name, task.signal, changed).catch((error: unknown) => {
    log.warn("the certificate task failed", { name, error: chainText(error) });
  });
  return new Issuer(resolver, seen, task);
}

/// The ACME configuration of `name`.
export function acmeConfig(authority: Authority, name: string): AcmeConfig {
  let config = new AcmeConfig([name]).directory(authority.directory);
  if (authority.client !== undefined) config = config.caRoot(authority.client);
  if (authority.contact !== undefined) config = config.contactPush(contactUri(authority.contact));
  return config;
}

/// The ACME contact URI for `contact`, written with or without `mailto:`.
export function contactUri(contact: string): string {
  const trimmed = contact.trim();
  const address = trimmed.startsWith("mailto:") ? trimmed.slice("mailto:".length) : trimmed;
  return `mailto:${address}`;
}

/// Drives the ACME state of `name`, noting the last error until an event succeeds. Aborting `signal` stops
/// the state at once, as dropping the Rust task dropped it.
async function follow(
  state: AcmeState,
  seen: Seen,
  name: string,
  signal: AbortSignal,
  changed: () => void,
): Promise<void> {
  const stop = (): void => state.stop();
  if (signal.aborted) {
    stop();
    return;
  }
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const event = await state.next();
      if (event === undefined || signal.aborted) return;
      record(seen, name, event);
      changed();
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/// Notes the outcome of one ACME event: its error, or none once one succeeds.
export function record(seen: Seen, name: string, event: AcmeEvent): void {
  const error = event.ok ? undefined : event.error;
  log.info("certificate", { name, event: event.ok ? `Some(${event.event})` : "None", error: error === undefined ? undefined : dbg(error) });
  seen.error = error;
}

/// Creates `dir`, mode 0700, warning when it cannot.
function privateDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o700);
  } catch (error) {
    log.warn("cannot create the certificate cache", { error, path: dir });
  }
}

/// The names the self-signed certificate covers: every address, loopback and `localhost`.
/// Not the domain: connections by name get the domain's own certificate, and the pinned one never changes with it.
export function names(hosts: readonly IpAddr[]): string[] {
  return sortDedup([...hosts, "127.0.0.1", "localhost"]);
}

/// Whether `tls_cert` and `tls_key` set the pinned certificate.
function pinnedConfigured(config: Config): config is Config & { tlsCert: string; tlsKey: string } {
  return config.tlsCert !== undefined && config.tlsKey !== undefined;
}

/// Uses `tls_cert` and `tls_key` when both are configured.
/// With no configured pair, loads `data_dir/tls` and creates a self-signed pair for `wanted` if either file is missing.
/// The pair remains unchanged when server addresses change. [`createRotatedPinned`] replaces it.
/// Loads the uploaded certificate and ACME authority from `[acme]`.
export async function createOrLoad(config: Config, wanted: readonly string[]): Promise<ServerTls> {
  const authority = Authority.fromConfig(config);
  if (!pinnedConfigured(config)) {
    const [cert, key] = pairPaths(join(config.dataDir, "tls"));
    if (!fs.existsSync(cert) || !fs.existsSync(key)) await createPair(cert, key, wanted);
  }
  return loadWith(config, authority);
}

/// Loads the configured pair or the existing pair in `data_dir/tls`.
/// The pair must already exist when `tls_cert` and `tls_key` are unset.
export function load(config: Config): ServerTls {
  return loadWith(config, Authority.fromConfig(config));
}

function loadWith(config: Config, authority: Authority): ServerTls {
  const tls = pinnedConfigured(config)
    ? loadPair(config.tlsCert, config.tlsKey, "custom", authority)
    : loadPair(...pairPaths(join(config.dataDir, "tls")), "self_signed", authority);
  let custom: Custom | undefined;
  try {
    custom = loadCustom(config.dataDir);
  } catch (error) {
    log.warn("cannot load the uploaded certificate", { error: chainText(error) });
    return tls;
  }
  tls.resolver().setCustom(custom);
  return tls;
}

function pairPaths(dir: string): [string, string] {
  return [join(dir, "cert.pem"), join(dir, "key.pem")];
}

/// Creates a self-signed pair for `wanted` and writes it to `cert` and `key`, mode 0600.
async function createPair(cert: string, key: string, wanted: readonly string[]): Promise<void> {
  log.info("creating a self-signed certificate", { names: wanted.join(",") });
  let pair: KeyPair;
  try {
    pair = await createSimpleSelfSigned(wanted);
  } catch (error) {
    throw error instanceof SetupError ? error : new SetupError({ kind: "Certificate", source: error });
  }
  writePrivate(key, new TextEncoder().encode(pair.key));
  writePrivate(cert, new TextEncoder().encode(pair.cert));
}

/// Replaces the self-signed pinned pair with a new one for `wanted`, served from the next connection on.
/// Every client that pinned the old fingerprint has to pin the new one.
/// Refused while `tls_cert`/`tls_key` set the pinned certificate.
export async function createRotatedPinned(config: Config, tls: ServerTls, wanted: readonly string[]): Promise<void> {
  if (pinnedConfigured(config)) throw new SetupError({ kind: "PinnedConfigured" });
  const [cert, key] = pairPaths(join(config.dataDir, "tls"));
  await createPair(cert, key, wanted);
  tls.resolver().replaceOwn(own(cert, key, "self_signed"));
}

/// The certificate chain in `cert` and the fingerprint of its leaf.
function readChain(cert: string): { chain: Uint8Array[]; fingerprint: string } {
  const chain = certificates(pemFile(cert));
  const leaf = chain[0];
  if (leaf === undefined) throw new SetupError({ kind: "NoCertificate", path: cert });
  return { chain, fingerprint: sha256Hex(leaf) };
}

function sha256Hex(der: Uint8Array): string {
  return createHash("sha256").update(der).digest("hex");
}

/// The fingerprint clients pin for the server on this machine: of `tls_cert`, or of the self-signed certificate.
export function fingerprint(config: Config): string {
  const cert = config.tlsCert ?? join(join(config.dataDir, "tls"), "cert.pem");
  return readChain(cert).fingerprint;
}

function loadPair(cert: string, key: string, source: Source, authority: Authority): ServerTls {
  return new ServerTls(new CertResolver(own(cert, key, source), authority));
}

function own(cert: string, key: string, source: Source): Own {
  const { chain, fingerprint: print } = readChain(cert);
  const leaf = chain[0];
  if (leaf === undefined) throw new SetupError({ kind: "NoCertificate", path: cert });
  const info = CertInfo.parse(source, leaf);
  const item = privateKey(pemFile(key));
  if (item === undefined) throw new SetupError({ kind: "Pem", path: key, source: new PemError("no private key") });
  let pair: KeyPair;
  try {
    pair = certifiedKey(chain, loadPrivateKey(item));
  } catch (error) {
    if (error instanceof TlsError) throw new SetupError({ kind: "Tls", source: error });
    throw error;
  }
  return { key: pair, info, fingerprint: print };
}

function invalidField(field: string, message: string): SetupError {
  return new SetupError({ kind: "Field", code: "invalid_certificate", field, message });
}

/// An uploaded chain and key that parse and belong together.
function buildCustom(certPem: string, keyPem: string): Custom {
  let chain: Uint8Array[];
  try {
    chain = certificates(pemBlocks(certPem));
  } catch (error) {
    if (error instanceof PemError) throw invalidField("cert_pem", `cert_pem is not PEM: ${error.message}`);
    throw error;
  }
  const leaf = chain[0];
  if (leaf === undefined) throw invalidField("cert_pem", "cert_pem holds no CERTIFICATE block");
  let info: CertInfo;
  try {
    info = CertInfo.parse("custom", leaf);
  } catch (error) {
    if (error instanceof SetupError) throw error.onField("cert_pem");
    throw error;
  }
  let item: Pem | undefined;
  try {
    item = privateKey(pemBlocks(keyPem));
  } catch (error) {
    if (error instanceof PemError) throw invalidField("key_pem", `key_pem holds no private key: ${error.message}`);
    throw error;
  }
  if (item === undefined) throw invalidField("key_pem", "key_pem holds no private key");
  let signing: SigningKey;
  try {
    signing = loadPrivateKey(item);
  } catch (error) {
    if (error instanceof TlsError) throw invalidField("key_pem", `the private key cannot sign: ${error.message}`);
    throw error;
  }
  let key: KeyPair;
  try {
    key = certifiedKey(chain, signing);
  } catch (error) {
    if (error instanceof TlsError) {
      throw invalidField("key_pem", `the private key does not belong to the certificate: ${error.message}`);
    }
    throw error;
  }
  return new Custom(key, info);
}

/// Checks an uploaded certificate chain and key: PEM, matching, not expired, naming at least one DNS name.
export function parseCustom(certPem: string, keyPem: string): Custom {
  const custom = buildCustom(certPem, keyPem);
  if (CertInfo.expired(custom.info)) {
    throw new SetupError({
      kind: "Field",
      code: "certificate_expired",
      field: "cert_pem",
      message: `the certificate expired on ${toRfc3339(custom.info.not_after)}`,
    });
  }
  if (custom.info.names.every((name) => parseIpAddr(name) !== null)) {
    throw new SetupError({
      kind: "Field",
      code: "invalid_certificate",
      field: "cert_pem",
      message: "the certificate names no DNS name; connections by address keep the pinned certificate",
    });
  }
  return custom;
}

/// Saves an uploaded certificate in `data_dir/tls`, mode 0600, so it survives restarts.
export function saveCustom(dataDir: string, certPem: string, keyPem: string): void {
  const dir = join(dataDir, "tls");
  writePrivate(join(dir, CUSTOM_KEY), new TextEncoder().encode(keyPem));
  writePrivate(join(dir, CUSTOM_CERT), new TextEncoder().encode(certPem));
}

/// Deletes the uploaded certificate; a missing one is fine.
export function removeCustom(dataDir: string): void {
  for (const file of [CUSTOM_CERT, CUSTOM_KEY]) {
    const path = join(join(dataDir, "tls"), file);
    try {
      fs.unlinkSync(path);
    } catch (source) {
      if ((source as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new SetupError({ kind: "File", path, source });
    }
  }
}

/// The saved uploaded certificate, if any. An expired one still loads, so its state shows.
export function loadCustom(dataDir: string): Custom | undefined {
  const cert = join(join(dataDir, "tls"), CUSTOM_CERT);
  if (!fs.existsSync(cert)) return undefined;
  const key = join(join(dataDir, "tls"), CUSTOM_KEY);
  return buildCustom(readText(cert), readText(key));
}

// PEM, keys and the checks rustls made of them

const CERTIFICATE = "CERTIFICATE";
/// The private key PEM labels rustls took (PKCS#1 RSA, SEC1 EC, PKCS#8) and the encoding each holds.
const PRIVATE_KEY_TYPES: Readonly<Record<string, "pkcs1" | "sec1" | "pkcs8">> = {
  "RSA PRIVATE KEY": "pkcs1",
  "EC PRIVATE KEY": "sec1",
  "PRIVATE KEY": "pkcs8",
};

/// The certificates among `blocks`, in order.
function certificates(blocks: readonly Pem[]): Uint8Array[] {
  return blocks.filter((block) => block.tag === CERTIFICATE).map((block) => block.contents);
}

/// The first private key among `blocks`.
function privateKey(blocks: readonly Pem[]): Pem | undefined {
  return blocks.find((block) => Object.hasOwn(PRIVATE_KEY_TYPES, block.tag));
}

/// The PEM blocks of the file `path`. A file that cannot be read or decoded is a `Pem` error of `path`.
function pemFile(path: string): Pem[] {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (source) {
    throw new SetupError({ kind: "Pem", path, source });
  }
  try {
    return pemBlocks(text);
  } catch (source) {
    if (source instanceof PemError) throw new SetupError({ kind: "Pem", path, source });
    throw source;
  }
}

/// A key rustls can sign with, and its public key as `SubjectPublicKeyInfo` DER.
interface SigningKey {
  key: KeyObject;
  spki: Uint8Array;
}

/// The keys rustls 0.23 with ring signs with (`any_supported_type`): RSA of 2048 to 8192 bits with a public
/// exponent of at least 65537, ECDSA P-256 or P-384, Ed25519 in PKCS#8. Throws `TlsError` for any other key,
/// with the runtime's message when it cannot read the key at all.
function loadPrivateKey(item: Pem): SigningKey {
  const type = PRIVATE_KEY_TYPES[item.tag] ?? "pkcs8";
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(item.contents), format: "der", type });
  } catch (error) {
    throw new TlsError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  const details = key.asymmetricKeyDetails ?? {};
  let supported = false;
  if (key.asymmetricKeyType === "rsa" && type !== "sec1") {
    const bits = details.modulusLength ?? 0;
    const exponent = details.publicExponent ?? 0n;
    supported = bits >= 2048 && bits <= 8192 && exponent >= 65537n && exponent <= (1n << 33n) - 1n;
  } else if (key.asymmetricKeyType === "ec") {
    supported = details.namedCurve === "prime256v1" || details.namedCurve === "secp384r1";
  } else if (key.asymmetricKeyType === "ed25519") {
    supported = type === "pkcs8";
  }
  if (!supported) {
    throw new TlsError(
      "unsupported key: use RSA of 2048 to 8192 bits with an exponent of at least 65537, ECDSA P-256 or P-384, or Ed25519",
    );
  }
  const spki = new Uint8Array(createPublicKey(key).export({ type: "spki", format: "der" }));
  return { key, spki };
}

/// Extensions webpki understands include key usage, subject alternative names, basic constraints, name constraints,
/// CRL distribution points, extended key usage, and signed certificate timestamps.
/// An unknown critical extension makes webpki reject the certificate.
const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  "2.5.29.15",
  "2.5.29.17",
  "2.5.29.19",
  "2.5.29.30",
  "2.5.29.31",
  "2.5.29.37",
  "1.3.6.1.4.1.11129.2.4.2",
]);

/// Matches rustls checks before serving `chain` with `signing` (`CertifiedKey::new` and `keys_match` via webpki).
/// The leaf must parse as X.509 v3, contain no unknown critical extension, and hold the signing key's public key.
/// Throws `TlsError` when a check fails.
function certifiedKey(chain: Uint8Array[], signing: SigningKey): KeyPair {
  const leaf = chain[0];
  if (leaf === undefined) throw new TlsError("no certificate");
  let cert: Certificate;
  try {
    cert = new Certificate(leaf);
  } catch (error) {
    throw new TlsError(`the certificate does not parse: ${errorText(error)}`, { cause: error });
  }
  if (cert.version !== 2) throw new TlsError(`the certificate is X.509 v${cert.version + 1}, not v3`);
  const unknown = cert.extensionFlags.find((extension) => extension.critical && !KNOWN_EXTENSIONS.has(extension.oid));
  if (unknown !== undefined) throw new TlsError(`the certificate has an unsupported critical extension ${unknown.oid}`);
  if (Buffer.compare(Buffer.from(cert.publicKey.rawData), Buffer.from(signing.spki)) !== 0) {
    throw new TlsError("the key is not the certificate's");
  }
  const key = String(signing.key.export({ type: "pkcs8", format: "pem" }));
  return { cert: chain.map(certificatePem).join(""), key };
}

/// rustls' `RootCertStore::add`: the certificate must parse (v1 roots too); the TLS stack verifies the rest.
function trustAnchor(der: Uint8Array): void {
  try {
    void new Certificate(der);
  } catch (error) {
    throw new TlsError(`the root certificate does not parse: ${errorText(error)}`, { cause: error });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/// Sends a fatal alert. Closes the connection after the alert is flushed, as rustls does after a refused handshake.
/// The listener may pause the socket while peeking. Waiting for the peer's FIN could leave it open.
function refuse(raw: Socket, alert: Uint8Array): void {
  raw.write(alert, () => raw.destroy());
}
