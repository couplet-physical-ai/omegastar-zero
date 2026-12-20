//! ACME certificates for setup use TLS-ALPN-01 (RFC 8737).
//! `@fishballpkg/acme` handles JWS, nonces, accounts, orders, authorizations,
//! challenges, finalization, and certificate downloads.
//!
//! This file preserves compatibility with `rustls-acme` 0.15.4 from v0.2.5.
//! It preserves v0.2.5's `DirCache` file names and contents, plus the `NoCache` option.
//! It also provides configuration and `AcmeState`.
//! The state loads, orders, and renews one certificate. It reports events and applies backoff.
//!
//! The resolver selects issued or challenge certificates during TLS handshakes.
//! `parseClientHello` and `serveTlsAlpnChallenge` let the server answer
//! validation connections because Bun TLS servers do not negotiate ALPN.

import "reflect-metadata";

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import type net from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";

import {
  AccountDoesNotExistError,
  ACME_DIRECTORY_URLS,
  type AcmeAccount,
  type AcmeAuthorization,
  type AcmeAuthorizationObjectSnapshot,
  AcmeClient,
  type AcmeOrderPollStatusConfig,
  CryptoKeyUtils,
} from "@fishballpkg/acme";
import { PemConverter, X509Certificate } from "@peculiar/x509";

import { debugStr, logger, parseIpAddr, webpkiLeafRefusal } from "../../core/index.ts";
import { createTlsAlpn01Certificate, type KeyPair } from "./x509.ts";

export type { KeyPair } from "./x509.ts";

export const LETS_ENCRYPT_STAGING_DIRECTORY: string = ACME_DIRECTORY_URLS.LETS_ENCRYPT_STAGING;
export const LETS_ENCRYPT_PRODUCTION_DIRECTORY: string = ACME_DIRECTORY_URLS.LETS_ENCRYPT;
/// The ALPN protocol of TLS-ALPN-01 validation connections (RFC 8737).
export const ACME_TLS_ALPN_NAME = "acme-tls/1";
/// axum-server's TLS handshake timeout, which bounded validation connections in the Rust server.
export const HANDSHAKE_TIMEOUT_MS = 10_000;

const stateLog = logger("rustls_acme::state");
const noCacheLog = logger("rustls_acme::caches::no");
const resolverLog = logger("rustls_acme::resolver");
const handshakeLog = logger("rustls::msgs::handshake");

/// An error's message, or its text.
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Requests to the ACME server

/// Trust roots for ACME server requests. `undefined` keeps the runtime's public roots,
/// as a `tls` option without `ca` does. The scope also carries the state's abort signal.
interface Scope {
  ca: string[] | undefined;
  signal: AbortSignal;
}

const scope = new AsyncLocalStorage<Scope>();
let scopedFetch: typeof fetch | undefined;

/// Checks the ACME server's certificate as rustls (webpki) did.
/// It checks the name after chain verification and before sending request bytes.
/// It also rejects a CA certificate used as the server's own and a certificate without subjectAltName.
/// BoringSSL accepts both cases.
function checkServerIdentity(host: string, cert: tls.PeerCertificate): Error | undefined {
  return tls.checkServerIdentity(host, cert) ?? webpkiLeafRefusal(cert.raw);
}

/// The library uses global `fetch` and accepts no request options.
/// Inside `scope.run(…)`, the wrapper applies configured roots and checks certificates as webpki did.
/// It also cancels scoped requests when the state aborts. An empty root list trusts no certificates.
/// Requests outside the scope pass through unchanged.
function installScopedFetch(): void {
  if (scopedFetch !== undefined && globalThis.fetch === scopedFetch) return;
  const inner = globalThis.fetch;
  const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const current = scope.getStore();
    if (current === undefined) return inner(input, init);
    if (current.ca !== undefined && current.ca.length === 0) {
      return Promise.reject(new Error("no root certificate is trusted for the ACME server"));
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, current.signal]) : current.signal;
    // A request with its own `checkServerIdentity` gets a connection of its own, so none skips the check.
    const checked: BunFetchRequestInitTLS = { rejectUnauthorized: true, checkServerIdentity };
    if (current.ca !== undefined) checked.ca = current.ca;
    return inner(input, { ...init, signal, tls: checked });
  };
  scopedFetch = Object.assign(wrapped, inner);
  globalThis.fetch = scopedFetch;
}

// The resolver

/// Picks the certificate for a TLS handshake: the challenge certificate for a TLS-ALPN-01 validation
/// connection to the name being validated, else the issued certificate (`ResolvesServerCertAcme`).
export interface AcmeResolver {
  resolve(serverName: string | undefined, alpn: readonly string[]): KeyPair | undefined;
}

class ResolvesServerCertAcme implements AcmeResolver {
  private cert: KeyPair | undefined;
  private challengeData: { sni: string; cert: KeyPair } | undefined;

  setCert(cert: KeyPair): void {
    this.cert = cert;
  }

  setTlsAlpn01ChallengeData(domain: string, cert: KeyPair): void {
    this.challengeData = { sni: domain, cert };
  }

  clearChallengeData(): void {
    this.challengeData = undefined;
  }

  resolve(serverName: string | undefined, alpn: readonly string[]): KeyPair | undefined {
    if (isTlsAlpnChallenge(alpn)) {
      if (serverName === undefined) {
        resolverLog.debug("client did not supply SNI");
        return undefined;
      }
      const data = this.challengeData;
      return data !== undefined && data.sni === serverName ? data.cert : undefined;
    }
    return this.cert;
  }
}

/// Whether the client's ALPN list makes the connection a TLS-ALPN-01 validation: exactly `acme-tls/1`.
export function isTlsAlpnChallenge(alpn: readonly string[]): boolean {
  return alpn.length === 1 && alpn[0] === ACME_TLS_ALPN_NAME;
}

// Caches

/// Where the ACME client keeps its account key and certificates (`CertCache` + `AccountCache`).
/// Failures reject; their message (or OS error text) shows up in the state's error events.
export interface AcmeCache {
  loadCert(domains: string[], directoryUrl: string): Promise<Uint8Array | undefined>;
  storeCert(domains: string[], directoryUrl: string, cert: Uint8Array): Promise<void>;
  loadAccount(contact: string[], directoryUrl: string): Promise<Uint8Array | undefined>;
  storeAccount(contact: string[], directoryUrl: string, account: Uint8Array): Promise<void>;
}

function cacheHash(items: readonly string[], directoryUrl: string): string {
  const hash = crypto.createHash("sha256");
  for (const item of items) {
    hash.update(item);
    hash.update(Uint8Array.of(0));
  }
  hash.update(directoryUrl);
  return hash.digest("base64url");
}

/// `rustls-acme`'s `DirCache` writes one file per certificate and account.
/// Each name hashes the domains or contacts with the directory URL.
/// This lets the Rust server find and reuse its cache files.
export class DirCache implements AcmeCache {
  constructor(readonly dir: string) {}

  static cachedAccountFileName(contact: readonly string[], directoryUrl: string): string {
    return `cached_account_${cacheHash(contact, directoryUrl)}`;
  }

  static cachedCertFileName(domains: readonly string[], directoryUrl: string): string {
    return `cached_cert_${cacheHash(domains, directoryUrl)}`;
  }

  private async readIfExist(file: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await fs.readFile(path.join(this.dir, file)));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async write(file: string, contents: Uint8Array): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, file), contents);
  }

  loadCert(domains: string[], directoryUrl: string): Promise<Uint8Array | undefined> {
    return this.readIfExist(DirCache.cachedCertFileName(domains, directoryUrl));
  }

  storeCert(domains: string[], directoryUrl: string, cert: Uint8Array): Promise<void> {
    return this.write(DirCache.cachedCertFileName(domains, directoryUrl), cert);
  }

  loadAccount(contact: string[], directoryUrl: string): Promise<Uint8Array | undefined> {
    return this.readIfExist(DirCache.cachedAccountFileName(contact, directoryUrl));
  }

  storeAccount(contact: string[], directoryUrl: string, account: Uint8Array): Promise<void> {
    return this.write(DirCache.cachedAccountFileName(contact, directoryUrl), account);
  }
}

/// rustls-acme's `NoCache`: keeps nothing.
export class NoCache implements AcmeCache {
  async loadCert(_domains: string[], _directoryUrl: string): Promise<Uint8Array | undefined> {
    noCacheLog.info("no cert cache configured, could not load certificate");
    return undefined;
  }

  async storeCert(_domains: string[], _directoryUrl: string, _cert: Uint8Array): Promise<void> {
    noCacheLog.info("no cert cache configured, could not store certificate");
  }

  async loadAccount(_contact: string[], _directoryUrl: string): Promise<Uint8Array | undefined> {
    noCacheLog.info("no account cache configured, could not load account");
    return undefined;
  }

  async storeAccount(_contact: string[], _directoryUrl: string, _account: Uint8Array): Promise<void> {
    noCacheLog.info("no account cache configured, could not store account");
  }
}

// Configuration

/// What to ask the ACME server for, and where to keep it (`AcmeConfig`).
export class AcmeConfig {
  directoryUrl: string = LETS_ENCRYPT_STAGING_DIRECTORY;
  readonly domains: string[];
  contact: string[] = [];
  /// PEM roots trusted for the ACME server's HTTPS; undefined means the public roots.
  caRoots: string[] | undefined;
  cacheImpl: AcmeCache = new NoCache();

  constructor(domains: string[]) {
    this.domains = [...domains];
  }

  directory(url: string): AcmeConfig {
    this.directoryUrl = url;
    return this;
  }

  /// Adds a contact URI; an email address needs its `mailto:` prefix.
  contactPush(uri: string): AcmeConfig {
    this.contact.push(uri);
    return this;
  }

  /// Trusts only the certificates in `pem` for the ACME server's HTTPS, as a private or test authority needs.
  /// Without a certificate in `pem` nothing is trusted, as with rustls's empty root store.
  caRoot(pem: string): AcmeConfig {
    this.caRoots = PemConverter.decodeWithHeaders(pem)
      .filter((block) => block.type === "CERTIFICATE")
      .map((block) => `${PemConverter.encode(block.rawData, "CERTIFICATE")}\n`);
    return this;
  }

  cache(cache: AcmeCache): AcmeConfig {
    this.cacheImpl = cache;
    return this;
  }

  state(): AcmeState {
    return new AcmeState(this);
  }
}

// The state machine

/// An ACME state step returns `ok` with a `rustls-acme` `EventOk` name, such as `DeployedNewCert`.
/// Errors name the failed operation, as `EventError` did; examples include `order: …` and `cert cache store: …`.
export type AcmeEvent = { ok: true; event: string } | { ok: false; error: string };

const MAX_TIMER_MS = 2 ** 31 - 1;

class Stopped extends Error {}

/// Sleeps `ms`, or rejects with `Stopped` when `signal` aborts.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Stopped());
      return;
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, Math.min(ms, MAX_TIMER_MS)),
    );
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Stopped());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/// Sleeps until the monotonic `deadline` (`performance.now()` milliseconds), however far away it is.
async function sleepUntil(deadline: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    const left = deadline - performance.now();
    if (left <= 0) return;
    await sleep(left, signal);
  }
}

/// How an order is polled while the server works on it.
const ORDER_POLL: Omit<AcmeOrderPollStatusConfig, "pollUntil"> = {
  interval: 1000,
  timeout: 300_000,
  onAfterFailAttempt: (order) => stateLog.info(`order ${order.status}`),
};

/// `AcmeState` gets and renews a certificate for the configured domains.
/// Each `next()` call runs until it returns an event. It loads a cached certificate
/// and renews it after two thirds of its validity have elapsed.
/// It loads a cached account key or creates one, then orders with TLS-ALPN-01 and stores the result.
/// The retry delay doubles from 1 second to 65,536 seconds after failures.
export class AcmeState {
  private readonly config: AcmeConfig;
  private readonly acmeResolver = new ResolvesServerCertAcme();
  /// The account key as PKCS#8 DER: the cached one, or the key of the account this state created.
  private accountKey: Uint8Array | undefined;
  /// The account the last step created; the order continues with it in the next step.
  private created: AcmeAccount | undefined;
  private earlyAction: (() => Promise<AcmeEvent>) | undefined;
  private loadCertPending = true;
  private loadAccountPending = true;
  private orderPending = false;
  private backoffCnt = 0;
  private wait: number | undefined;
  private readonly abort = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: AcmeConfig) {
    this.config = config;
  }

  resolver(): AcmeResolver {
    return this.acmeResolver;
  }

  /// Stops the state. Pending and future `next()` calls resolve to undefined.
  /// The state cancels requests and timers, matching a dropped Rust task.
  stop(): void {
    this.abort.abort();
  }

  /// The next event, or undefined once stopped.
  next(): Promise<AcmeEvent | undefined> {
    const signal = this.abort.signal;
    if (signal.aborted) return Promise.resolve(undefined);
    const run = this.queue.then(() => (signal.aborted ? undefined : this.nextInfinite()));
    this.queue = run.catch(() => undefined);
    return new Promise<AcmeEvent | undefined>((resolve, reject) => {
      const onAbort = (): void => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(
        (event) => {
          signal.removeEventListener("abort", onAbort);
          resolve(signal.aborted ? undefined : event);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted || error instanceof Stopped) resolve(undefined);
          else reject(error);
        },
      );
    });
  }

  /// Runs `step` with the ACME server's trusted roots and the state's abort signal on every request.
  private inScope<T>(step: () => Promise<T>): Promise<T> {
    installScopedFetch();
    return scope.run({ ca: this.config.caRoots, signal: this.abort.signal }, step);
  }

  private async nextInfinite(): Promise<AcmeEvent> {
    const config = this.config;
    const signal = this.abort.signal;
    for (;;) {
      const early = this.earlyAction;
      if (early !== undefined) {
        this.earlyAction = undefined;
        return await early();
      }

      if (this.wait !== undefined) {
        await sleepUntil(this.wait, signal);
        this.wait = undefined;
      }

      if (this.loadCertPending) {
        this.loadCertPending = false;
        let pem: Uint8Array | undefined;
        try {
          pem = await config.cacheImpl.loadCert(config.domains, config.directoryUrl);
        } catch (error) {
          return { ok: false, error: `cert cache load: ${errorText(error)}` };
        }
        if (pem !== undefined) return this.processCert(pem, true);
      }

      if (this.loadAccountPending) {
        this.loadAccountPending = false;
        try {
          const key = await config.cacheImpl.loadAccount(config.contact, config.directoryUrl);
          if (key !== undefined) this.accountKey = key;
        } catch (error) {
          return { ok: false, error: `account cache load: ${errorText(error)}` };
        }
      }

      if (this.orderPending) {
        this.orderPending = false;
        let pem: Uint8Array;
        try {
          let account = this.created;
          this.created = undefined;
          if (account === undefined) {
            const [signedIn, created] = await this.inScope(() => this.signIn());
            if (created) {
              // The new account's key is kept before it orders, as rustls-acme kept a new key before using it.
              this.created = signedIn;
              this.orderPending = true;
              return await this.storeAccount(signedIn);
            }
            account = signedIn;
          }
          const ordering = account;
          pem = await this.inScope(() => this.order(ordering));
        } catch (error) {
          if (signal.aborted || error instanceof Stopped) throw error;
          this.wait = performance.now() + 1000 * 2 ** this.backoffCnt;
          this.backoffCnt = Math.min(this.backoffCnt + 1, 16);
          return { ok: false, error: `order: ${errorText(error)}` };
        }
        this.backoffCnt = 0;
        return this.processCert(pem, false);
      }
      this.orderPending = true;
    }
  }

  /// Signs in with the cached account key when available.
  /// If no key is cached or the server has no account for it, creates an account with a new key.
  /// Returns the account and whether it was created.
  private async signIn(): Promise<[AcmeAccount, boolean]> {
    const key = this.accountKey;
    const keyPair =
      key === undefined ? undefined : await CryptoKeyUtils.importKeyPairFromPemPrivateKey(PemConverter.encode(key, "PRIVATE KEY"));
    const client = await AcmeClient.init(this.config.directoryUrl);
    checkDirectory(client, this.config.directoryUrl);
    if (keyPair !== undefined) {
      try {
        return [await client.login({ keyPair }), false];
      } catch (error) {
        if (!(error instanceof AccountDoesNotExistError)) throw error;
        stateLog.info("the ACME server has no account for the cached key, creating one");
      }
    }
    const emails = this.config.contact.map((uri) => uri.replace(/^mailto:/, ""));
    return [await client.createAccount({ emails }), true];
  }

  /// Stores the key of a created account in the cache, PKCS#8 DER as rustls-acme wrote it.
  private async storeAccount(account: AcmeAccount): Promise<AcmeEvent> {
    const config = this.config;
    try {
      const key = new Uint8Array(await crypto.subtle.exportKey("pkcs8", account.keyPair.privateKey));
      this.accountKey = key;
      await config.cacheImpl.storeAccount(config.contact, config.directoryUrl, key);
      return { ok: true, event: "AccountCacheStore" };
    } catch (error) {
      return { ok: false, error: `account cache store: ${errorText(error)}` };
    }
  }

  /// Deploys a certificate from the cache or the server and schedules its renewal.
  private processCert(pem: Uint8Array, cached: boolean): AcmeEvent {
    let parsed: { cert: KeyPair; validity: [number, number] };
    try {
      parsed = parseCert(pem);
    } catch (error) {
      if (!(error instanceof CertParseError)) throw error;
      return { ok: false, error: `${cached ? "cached cert parse" : "new cert parse"}: ${error.message}` };
    }
    this.acmeResolver.setCert(parsed.cert);
    const [notBefore, notAfter] = parsed.validity;
    const renewAt = notAfter - (notAfter - notBefore) / 3;
    this.wait = performance.now() + Math.max(0, renewAt - Date.now());
    if (cached) return { ok: true, event: "DeployedCachedCert" };
    const config = this.config;
    this.earlyAction = async (): Promise<AcmeEvent> => {
      try {
        await config.cacheImpl.storeCert(config.domains, config.directoryUrl, pem);
        return { ok: true, event: "CertCacheStore" };
      } catch (error) {
        return { ok: false, error: `cert cache store: ${errorText(error)}` };
      }
    };
    return { ok: true, event: "DeployedNewCert" };
  }

  /// Creates an order and downloads its certificate chain.
  /// The cache format stores the new P-256 key as PEM, followed by an empty line and the chain.
  private async order(account: AcmeAccount): Promise<Uint8Array> {
    const order = await account.createOrder({ domains: this.config.domains });
    // Authorizations run one after the other, so one challenge is pending at a time.
    for (const authorization of order.authorizations) await this.authorize(authorization);
    stateLog.info("completed all authorizations");
    await order.pollStatus({ ...ORDER_POLL, pollUntil: "ready" });
    stateLog.info("sending csr");
    const certKey = await order.finalize();
    await order.pollStatus({ ...ORDER_POLL, pollUntil: "valid" });
    stateLog.info("download certificate");
    const chain = await order.getCertificate();
    const keyPem = crypto.KeyObject.from(certKey.privateKey).export({ type: "pkcs8", format: "pem" });
    return new TextEncoder().encode(`${String(keyPem)}\n${chain}`);
  }

  /// Answers a pending TLS-ALPN-01 authorization.
  /// The resolver exposes the challenge certificate before validation starts and clears it after the authorization is decided.
  private async authorize(authorization: AcmeAuthorization): Promise<void> {
    const resolver = this.acmeResolver;
    const auth = await authorization.fetch();
    const domain = auth.identifier.value;
    if (auth.status === "valid") return;
    if (auth.status !== "pending") throw authorizationFailed(auth);
    const challenge = authorization.findChallenge("tls-alpn-01");
    if (challenge === undefined) throw new Error(`the ACME server offers no tls-alpn-01 challenge for ${domain}`);
    stateLog.info(`trigger challenge for ${domain}`);
    const digest = new Uint8Array(Buffer.from(await challenge.digestToken(), "base64url"));
    resolver.setTlsAlpn01ChallengeData(domain, await createTlsAlpn01Certificate(domain, digest));
    try {
      await challenge.submit();
      for (let i = 0; i < 5; i += 1) {
        await sleep(1000 * 2 ** i, this.abort.signal);
        const next = await authorization.fetch();
        if (next.status === "valid") return;
        if (next.status !== "pending") throw authorizationFailed(next);
        stateLog.info(`authorization for ${domain} still pending`);
      }
      throw new Error(`authorization for ${domain} failed too many times`);
    } finally {
      resolver.clearChallengeData();
    }
  }
}

/// `AcmeClient.init` accepts any JSON as the directory.
/// A problem document from an unavailable server is not a directory.
/// Without this check, it would fail on the first request with an unrelated error.
function checkDirectory(client: AcmeClient, url: string): void {
  const directory = client.directory as unknown as Record<string, unknown>;
  if (["newNonce", "newAccount", "newOrder"].every((name) => typeof directory[name] === "string")) return;
  const detail = typeof directory["detail"] === "string" ? `: ${directory["detail"]}` : "";
  throw new Error(`${url} answered no ACME directory${detail}`);
}

/// A decided authorization that is not valid, with the problem the server reported for its tls-alpn-01 challenge.
function authorizationFailed(auth: AcmeAuthorizationObjectSnapshot): Error {
  const challenge = auth.challenges.find((c) => c.type === "tls-alpn-01") as { error?: { type?: unknown; detail?: unknown } } | undefined;
  const problem = [challenge?.error?.type, challenge?.error?.detail].filter((part) => typeof part === "string" && part !== "");
  const reason = problem.length === 0 ? "" : `: ${problem.join(": ")}`;
  return new Error(`authorization for ${auth.identifier.value} is ${auth.status}${reason}`);
}

/// A cached or new certificate that cannot be deployed; the message is the reason.
class CertParseError extends Error {}

/// `AcmeState::parse_cert`: the key (first PEM block, a PKCS#8 ECDSA P-256 or P-384 key, as rustls's
/// `any_ecdsa_type` takes) and the chain (the other blocks), with the leaf's validity in milliseconds.
function parseCert(pem: Uint8Array): { cert: KeyPair; validity: [number, number] } {
  const blocks = PemConverter.decodeWithHeaders(new TextDecoder().decode(pem));
  const [first, ...chain] = blocks;
  const leafBlock = chain[0];
  if (first === undefined || leafBlock === undefined) throw new CertParseError(`expected 2 or more pem, got: ${blocks.length}`);
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: Buffer.from(first.rawData), format: "der", type: "pkcs8" });
  } catch (error) {
    throw new CertParseError(errorText(error));
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (key.asymmetricKeyType !== "ec" || (curve !== "prime256v1" && curve !== "secp384r1")) {
    throw new CertParseError("unsupported private key type");
  }
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(leafBlock.rawData);
  } catch (error) {
    throw new CertParseError(errorText(error));
  }
  return {
    cert: {
      cert: chain.map((block) => `${PemConverter.encode(block.rawData, "CERTIFICATE")}\n`).join(""),
      key: `${PemConverter.encode(first.rawData, "PRIVATE KEY")}\n`,
    },
    validity: [leaf.notBefore.getTime(), leaf.notAfter.getTime()],
  };
}

// TLS ClientHello

/// What the server needs from a ClientHello to pick a certificate: the SNI name as rustls's
/// `ClientHello::server_name()` gives it (lowercased; none for an address) and the ALPN protocols offered.
export interface ClientHello {
  serverName?: string;
  alpn: string[];
  /// The SNI extension named no valid DNS name; rustls aborts such a handshake (illegal_parameter).
  invalidServerName?: true;
}

const MAX_PAYLOAD = 16_384 + 2048;

class Reader {
  i = 0;
  constructor(readonly b: Uint8Array) {}

  left(): number {
    return this.b.length - this.i;
  }

  u8(): number {
    const v = this.b[this.i];
    if (v === undefined) throw new Error("short");
    this.i += 1;
    return v;
  }

  u16(): number {
    return this.u8() * 256 + this.u8();
  }

  take(n: number): Uint8Array {
    if (this.left() < n) throw new Error("short");
    const out = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return out;
  }
}

/// pki-types' DNS name check (`DnsName::try_from`).
function validDnsName(name: Uint8Array): boolean {
  if (name.length === 0 || name.length > 253) return false;
  type State = "start" | "non_numeric" | "all_numeric" | "zero" | "hex" | "hyphen";
  let state: State = "start";
  let start = 0;
  for (let idx = 0; ; idx += 1) {
    const c = name[idx];
    if (c === undefined || c === 0x2e) {
      const len = idx - start;
      if (len === 0 || len > 63 || state === "hyphen") return false;
      if (idx + 1 >= name.length) break;
      start = idx + 1;
      state = "start";
      continue;
    }
    const lower = c >= 0x61 && c <= 0x7a;
    const upper = c >= 0x41 && c <= 0x5a;
    if (lower || upper || c === 0x5f) {
      const hexLetter = (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
      if (state === "zero" && (c === 0x78 || c === 0x58)) state = "hex";
      else if (state === "hex" && hexLetter) state = "hex";
      else state = "non_numeric";
    } else if (c >= 0x30 && c <= 0x39) {
      if (state === "start") state = c === 0x30 ? "zero" : "all_numeric";
      else if (state === "all_numeric" || state === "zero") state = "all_numeric";
      else if (state === "hex") state = "hex";
      else state = "non_numeric";
    } else if (c === 0x2d) {
      if (idx === start) return false;
      state = "hyphen";
    } else {
      return false;
    }
  }
  return !(state === "all_numeric" || state === "zero" || state === "hex");
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/// Reads the SNI and ALPN of the ClientHello at the start of `buf`, which may span several TLS records.
/// "incomplete" when more bytes are needed; null when `buf` does not start with a well-formed ClientHello.
export function parseClientHello(buf: Uint8Array): ClientHello | "incomplete" | null {
  const handshake: Uint8Array[] = [];
  let handshakeLength = 0;
  let offset = 0;
  for (;;) {
    if (buf.length > offset && buf[offset] !== 0x16) return null;
    if (buf.length > offset + 1 && buf[offset + 1] !== 0x03) return null;
    if (buf.length < offset + 5) return "incomplete";
    const length = (buf[offset + 3] ?? 0) * 256 + (buf[offset + 4] ?? 0);
    if (length === 0 || length >= MAX_PAYLOAD) return null;
    if (buf.length < offset + 5 + length) {
      // The handshake header may already say this is no ClientHello.
      const partial = [...handshake, buf.subarray(offset + 5)];
      const head = Buffer.concat(partial);
      if (head.length > 0 && head[0] !== 0x01) return null;
      return "incomplete";
    }
    const fragment = buf.subarray(offset + 5, offset + 5 + length);
    handshake.push(fragment);
    handshakeLength += fragment.length;
    offset += 5 + length;
    const head = Buffer.concat(handshake);
    if (head[0] !== 0x01) return null;
    if (handshakeLength < 4) continue;
    const bodyLength = (head[1] ?? 0) * 65536 + (head[2] ?? 0) * 256 + (head[3] ?? 0);
    if (bodyLength > 0xffff) return null;
    if (handshakeLength < 4 + bodyLength) continue;
    try {
      return readClientHello(new Uint8Array(head.subarray(4, 4 + bodyLength)));
    } catch {
      return null;
    }
  }
}

function readClientHello(body: Uint8Array): ClientHello {
  const r = new Reader(body);
  r.take(2 + 32);
  const sessionId = r.u8();
  if (sessionId > 32) throw new Error("session id");
  r.take(sessionId);
  const suites = r.u16();
  if (suites % 2 !== 0) throw new Error("suites");
  r.take(suites);
  r.take(r.u8());
  const hello: ClientHello = { alpn: [] };
  if (r.left() === 0) return hello;
  const extensions = new Reader(r.take(r.u16()));
  if (r.left() !== 0) throw new Error("trailing data");
  const seen = new Set<number>();
  while (extensions.left() > 0) {
    const type = extensions.u16();
    const data = new Reader(extensions.take(extensions.u16()));
    if (seen.has(type)) throw new Error("duplicate extension");
    seen.add(type);
    if (type === 0) readServerName(data, hello);
    else if (type === 16) readAlpn(data, hello);
  }
  return hello;
}

function readServerName(data: Reader, hello: ClientHello): void {
  const length = data.u16();
  if (length === 0) throw new Error("empty server name list");
  const list = new Reader(data.take(length));
  if (data.left() !== 0) throw new Error("trailing data");
  let found: "dns" | "ip" | "invalid" | undefined;
  let name = "";
  while (list.left() > 0) {
    const type = list.u8();
    if (type !== 0) {
      list.take(list.left());
      break;
    }
    const nameLength = list.u16();
    if (nameLength === 0) throw new Error("empty host name");
    const raw = list.take(nameLength);
    if (found !== undefined) {
      handshakeLog.warn("Illegal SNI extension: duplicate host_name received");
      throw new Error("duplicate host_name");
    }
    const utf8Valid = (() => {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(raw);
        return true;
      } catch {
        return false;
      }
    })();
    const text = new TextDecoder().decode(raw);
    if (utf8Valid && validDnsName(raw)) {
      found = "dns";
      name = text.toLowerCase();
    } else if (utf8Valid && parseIpAddr(text) !== null) {
      handshakeLog.warn(`Illegal SNI extension: ignoring IP address presented as hostname (${hex(raw)})`);
      found = "ip";
    } else {
      handshakeLog.warn(`Illegal SNI hostname received ${debugStr(text)}`);
      found = "invalid";
    }
  }
  if (found === "dns") hello.serverName = name;
  else if (found === undefined || found === "invalid") hello.invalidServerName = true;
}

function readAlpn(data: Reader, hello: ClientHello): void {
  const length = data.u16();
  if (length === 0) throw new Error("empty protocol list");
  const list = new Reader(data.take(length));
  if (data.left() !== 0) throw new Error("trailing data");
  while (list.left() > 0) {
    const n = list.u8();
    if (n === 0) throw new Error("empty protocol name");
    hello.alpn.push(Buffer.from(list.take(n)).toString("latin1"));
  }
}

// Answering a validation connection

/// A duplex that first yields the bytes already read from `raw`, then `raw`'s own data, and writes to `raw`.
function replay(raw: net.Socket, first: Buffer): Duplex {
  const duplex = new Duplex({
    read() {
      raw.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      raw.write(chunk, (error) => callback(error ?? null));
    },
    final(callback) {
      raw.end();
      callback();
    },
    destroy(error, callback) {
      raw.destroy(error ?? undefined);
      callback(error);
    },
  });
  duplex.push(first);
  raw.on("data", (chunk: Buffer) => {
    if (!duplex.push(chunk)) raw.pause();
  });
  raw.on("end", () => duplex.push(null));
  raw.on("error", (error) => duplex.destroy(error));
  return duplex;
}

/// Answers a TLS-ALPN-01 validation connection: `first` holds the bytes already read from `raw` (at least
/// the ClientHello). Completes the handshake with ALPN `acme-tls/1` and `pair` (the challenge certificate),
/// then closes the connection. The whole connection is bounded by the 10 s handshake timeout.
export function serveTlsAlpnChallenge(raw: net.Socket, first: Buffer, pair: KeyPair): void {
  const duplex = replay(raw, first);
  const socket = new tls.TLSSocket(duplex as unknown as net.Socket, {
    isServer: true,
    ALPNProtocols: [ACME_TLS_ALPN_NAME],
    cert: pair.cert,
    key: pair.key,
  });
  const timer = setTimeout(() => {
    socket.destroy();
    raw.destroy();
  }, HANDSHAKE_TIMEOUT_MS);
  raw.once("close", () => clearTimeout(timer));
  socket.once("secure", () => socket.end());
  socket.on("error", () => {
    socket.destroy();
    raw.destroy();
  });
}
