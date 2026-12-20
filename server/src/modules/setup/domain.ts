//! The domain after setup: the preflight check, the change itself, and what the server shows about it.

import net from "node:net";

import { dns } from "bun";
import type { z } from "zod";

import {
  type AppState,
  bool,
  type IpAddr,
  logger,
  parseIpAddr,
  settings,
  string,
} from "../../core/index.ts";

import { SetupError } from "./error.ts";
import type { HostnameView } from "./hostnames.ts";
import type { Setup } from "./machine.ts";
import * as peers from "./peers.ts";
import type { CertInfo } from "./tls.ts";
import * as upgrade from "./upgrade.ts";

const log = logger("omz_setup::domain");

/// omz-identity's setting that says whether Google sign-in is on; read here, written there.
export const GOOGLE_SETTING = "access.google";
const REALM_SETTING = "access.realm";
const DEFAULT_REALM = "omz";
/// How long a DNS lookup or the port probe may take before its answer is given up.
export const PROBE_TIMEOUT_MS = 3_000;

/// Whether port 443 answers on the server's public address.
/// `open`: something answered on it, seen from this server. `closed`: the address refused the connection.
/// `unknown`: no answer in time: a firewall may drop it, or the network cannot reach its own public address.
export type Port = "open" | "closed" | "unknown";

/// The DNS answer for one service host.
export interface NameCheck {
  name: string;
  resolves_to: string[];
  matches: boolean;
}

/// The preflight answer: whether certificates can be issued for the domain, and what to fix otherwise.
export interface Check {
  domain: string;
  /// This server's addresses; the domain's A/AAAA records must name only these.
  expected_ips: string[];
  resolves_to: string[];
  /// The domain resolves, to this server only.
  matches: boolean;
  port_443: Port;
  /// `matches` and port 443 not closed; `PUT /api/v1/server/domain` refuses otherwise unless `skip_checks`.
  ready: boolean;
  /// Plain-language next steps, empty when there is nothing to do.
  advice: string[];
  /// The `<prefix>.<domain>` of each service host; these do not block `ready`.
  hostnames: NameCheck[];
}

/// What the DNS and port probes found, before judging.
export interface Found {
  domain: string;
  expected: IpAddr[];
  resolved: IpAddr[];
  port: Port;
  hostnames: [string, IpAddr[]][];
}

function texts(ips: readonly IpAddr[]): string[] {
  return ips.map((ip) => ip);
}

/// `203-0-113-7.sslip.io` for `203.0.113.7`: a name that resolves to the address without any DNS setup.
export function sslipName(ip: IpAddr): string {
  const dashed = ip.replaceAll(/[.:]/g, "-");
  return `${dashed}.sslip.io`;
}

function isV6(ip: IpAddr): boolean {
  return ip.includes(":");
}

/// The four octets of an IPv4 address in Rust's display form.
function octets(ip: IpAddr): number[] {
  return ip.split(".").map(Number);
}

/// The 16-bit groups of one side of `::` (a trailing `a.b.c.d` gives two).
function hexGroups(text: string): number[] {
  if (text === "") return [];
  const out: number[] = [];
  for (const part of text.split(":")) {
    if (part.includes(".")) {
      const [a = 0, b = 0, c = 0, d = 0] = octets(part);
      out.push((a << 8) | b, (c << 8) | d);
    } else {
      out.push(Number.parseInt(part, 16));
    }
  }
  return out;
}

/// The eight 16-bit groups of an IPv6 address in Rust's display form (`::` and a trailing `a.b.c.d` included).
function segments(ip: IpAddr): number[] {
  const gap = ip.indexOf("::");
  if (gap === -1) return hexGroups(ip);
  const head = hexGroups(ip.slice(0, gap));
  const tail = hexGroups(ip.slice(gap + 2));
  const zeros = Array.from({ length: Math.max(0, 8 - head.length - tail.length) }, () => 0);
  return [...head, ...zeros, ...tail];
}

/// Rust's `Ord` for `IpAddr`: every IPv4 address before every IPv6 one, then by octets or groups.
function compareIp(a: IpAddr, b: IpAddr): number {
  const av6 = isV6(a);
  const bv6 = isV6(b);
  if (av6 !== bv6) return av6 ? 1 : -1;
  const left = av6 ? segments(a) : octets(a);
  const right = bv6 ? segments(b) : octets(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isPublic(ip: IpAddr): boolean {
  if (!isV6(ip)) {
    const [a = 0, b = 0, c = 0, d = 0] = octets(ip);
    const isPrivate = a === 10 || (a === 172 && (b & 0xf0) === 16) || (a === 192 && b === 168);
    const isLoopback = a === 127;
    const isLinkLocal = a === 169 && b === 254;
    const isUnspecified = a === 0 && b === 0 && c === 0 && d === 0;
    const isDocumentation =
      (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
    const isShared = a === 100 && (b & 0xc0) === 64;
    return !(isPrivate || isLoopback || isLinkLocal || isUnspecified || isDocumentation || isShared);
  }
  const parts = segments(ip);
  const first = parts[0] ?? 0;
  const isLoopback = parts.slice(0, 7).every((g) => g === 0) && parts[7] === 1;
  const isUnspecified = parts.every((g) => g === 0);
  const isUniqueLocal = (first & 0xfe00) === 0xfc00;
  const isUnicastLinkLocal = (first & 0xffc0) === 0xfe80;
  return !(isLoopback || isUnspecified || isUniqueLocal || isUnicastLinkLocal);
}

/// The advice about the domain's records, and whether they name this server only.
function dnsAdvice(found: Found, primary: string, advice: string[]): boolean {
  const domain = found.domain;
  const foreign = found.resolved.filter((ip) => !found.expected.includes(ip));
  if (found.resolved.length === 0) {
    advice.push(
      `${domain} has no DNS record yet. Add an A record for ${domain} pointing to ${primary}; new records can take a few minutes to show up.`,
    );
    return false;
  }
  for (const ip of foreign) {
    const kind = isV6(ip) ? "AAAA" : "A";
    advice.push(
      `${domain} has an ${kind} record for ${ip}, which is not this server. Point it to ${primary}, or delete it.`,
    );
  }
  if (foreign.length > 0) {
    return false;
  }
  if (!found.resolved.some(isPublic)) {
    advice.push(
      `${domain} points to a private address, which a public certificate authority cannot reach. Let's Encrypt cannot issue a certificate for it: upload your own with server.certificate.set (PUT /api/v1/server/certificate).`,
    );
  }
  return true;
}

function portAdvice(port: Port, primary: string): string | undefined {
  switch (port) {
    case "open":
      return undefined;
    case "closed":
      return `Port 443 on ${primary} refused the connection. Allow inbound TCP 443 in the firewall or cloud security group: the certificate authority connects there to check the domain, and browsers use it.`;
    case "unknown":
      return `Could not confirm from this server that port 443 on ${primary} is open to the internet. Make sure inbound TCP 443 is allowed; certificates are issued and renewed through it.`;
  }
}

/// Turns what the probes found into the answer and its advice.
export function judge(found: Found): Check {
  const primary = found.expected[0] ?? "this server's address";
  const advice: string[] = [];
  const matches = dnsAdvice(found, primary, advice);
  const port = portAdvice(found.port, primary);
  if (port !== undefined) advice.push(port);
  const hostnames: NameCheck[] = found.hostnames.map(([name, resolved]) => ({
    name,
    resolves_to: texts(resolved),
    matches: resolved.length > 0 && resolved.every((ip) => found.expected.includes(ip)),
  }));
  const missing = hostnames.filter((check) => !check.matches).map((check) => check.name);
  if (missing.length > 0) {
    advice.push(
      `Service hosts ${missing.join(", ")} do not point to ${primary} yet. Add one wildcard record *.${found.domain} pointing to ${primary}, or one record per name.`,
    );
  }
  const first = found.expected[0];
  if (!matches && first !== undefined) {
    advice.push(`To try it without DNS, use ${sslipName(first)}: it always resolves to ${first}.`);
  }
  return {
    domain: found.domain,
    expected_ips: texts(found.expected),
    resolves_to: texts(found.resolved),
    matches,
    port_443: found.port,
    ready: matches && found.port !== "closed",
    advice,
    hostnames,
  };
}

/// The client went away, so hyper drops the handler future for the closed connection.
/// The handler stops at its await. No code after it runs, and nobody reads an answer.
export class Dropped extends Error {
  constructor() {
    super("the client went away");
    this.name = "Dropped";
  }
}

/// Throws [`Dropped`] once `signal` is aborted; call it after each await of a request's work.
export function stopIfDropped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Dropped();
}

/// The addresses `name` resolves to, sorted, through the system resolver (`getaddrinfo`).
/// The lookup result is discarded after 3 seconds. Rust could not interrupt `getaddrinfo`.
/// Its blocking thread kept running until the lookup completed.
/// Aborting `signal` discards the result and throws [`Dropped`] at once.
export async function resolve(name: string, signal?: AbortSignal): Promise<IpAddr[]> {
  type Answer = { ok: { address: string }[] } | { error: unknown } | { elapsed: true } | { dropped: true };
  stopIfDropped(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const elapsed = new Promise<Answer>((done) => {
    timer = setTimeout(() => done({ elapsed: true }), PROBE_TIMEOUT_MS);
    onAbort = () => done({ dropped: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const lookup: Promise<Answer> = (async () => {
    try {
      return { ok: await dns.lookup(name, { backend: "getaddrinfo", socketType: "tcp", port: 443 }) };
    } catch (error) {
      return { error };
    }
  })();
  const answer = await Promise.race([lookup, elapsed]);
  clearTimeout(timer);
  if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  if ("dropped" in answer) throw new Dropped();
  let ips: IpAddr[] = [];
  if ("ok" in answer) {
    for (const entry of answer.ok) {
      const ip = parseIpAddr(entry.address.replace(/%.*$/, ""));
      if (ip !== null) ips.push(ip);
    }
  } else if ("error" in answer) {
    log.info("no DNS answer", { name, error: answer.error });
  }
  ips = ips.toSorted(compareIp);
  return ips.filter((ip, index) => index === 0 || ips[index - 1] !== ip);
}

/// A listener that never reads: connections wait untouched, as in a backlog nobody accepts from, until it closes.
interface Holder {
  close(): void;
}

/// Listens on `host:port` when it can; nothing when the port is taken or needs root.
function listenQuietly(host: string, port: number): Promise<Holder | undefined> {
  return new Promise((done) => {
    const held: net.Socket[] = [];
    const server = net.createServer({ pauseOnConnect: true }, (socket) => {
      socket.on("error", () => {});
      held.push(socket);
    });
    const close = () => {
      server.close();
      for (const socket of held) socket.destroy();
    };
    server.once("error", () => {
      close();
      done(undefined);
    });
    server.listen({ host, port }, () => done({ close }));
  });
}

/// Connects to `target:port`. After 3 seconds, the attempt is abandoned and its socket destroyed.
/// Aborting `signal` throws [`Dropped`] at once.
function connect(target: IpAddr, port: number, signal?: AbortSignal): Promise<Port> {
  return new Promise((done, fail) => {
    if (signal?.aborted === true) {
      fail(new Dropped());
      return;
    }
    const socket = net.connect({ host: target, port });
    let settled = false;
    const finish = (answer: Port | Dropped) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.on("error", () => {});
      socket.destroy();
      if (answer instanceof Dropped) fail(answer);
      else done(answer);
    };
    const onAbort = () => finish(new Dropped());
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish("unknown"), PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish("open"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" ? "closed" : "unknown");
    });
  });
}

/// Connects to `target:443`, holding a listener there when nothing listens.
/// The answer is then about the network alone: whether it lets connections through.
/// Aborting `signal` destroys the probe socket, closes the listener and throws [`Dropped`].
export async function probe443(target: IpAddr, signal?: AbortSignal): Promise<Port> {
  const any = isV6(target) ? "::" : "0.0.0.0";
  // The kernel completes the handshake from the backlog; nothing needs to accept.
  const listener = await listenQuietly(any, 443);
  try {
    stopIfDropped(signal);
    return await connect(target, 443, signal);
  } finally {
    listener?.close();
  }
}

/// The lookups and the port probe `preflight` runs: `NETWORK`, or a test's stand-ins.
export interface Probes {
  resolve(name: string, signal?: AbortSignal): Promise<IpAddr[]>;
  probe443(target: IpAddr, signal?: AbortSignal): Promise<Port>;
}

export const NETWORK: Probes = { resolve, probe443 };

/// Runs the DNS and port checks for `domain` and the service hosts under it.
/// The domain lookup, the port probe and the service host lookups run at once, so a resolver that drops queries
/// costs one probe's time, not one per name. Then the wanted domain services check, all at once too.
/// An aborted request stops these checks at their current await and throws [`Dropped`].
/// Rust also stopped the checks when it dropped the handler future.
export async function preflight(
  setup: Setup,
  domain: string,
  wanted: Wanted,
  signal?: AbortSignal,
  probes: Probes = NETWORK,
): Promise<Check> {
  const expected = [...setup.hosts()];
  const names = setup.hostnames().entries().map((entry) => `${entry.prefix}.${domain}`);
  const looking = probes.resolve(domain, signal);
  const [resolved, port, found] = await Promise.all([
    looking,
    probePort(probes, expected, looking, signal),
    Promise.all(names.map((name) => probes.resolve(name, signal))),
  ]);
  const hostnames = names.map((name, i): [string, IpAddr[]] => [name, found[i] ?? []]);
  const check = judge({ domain, expected, resolved, port, hostnames });
  const checking = services().filter((service) => wanted.on.some((on) => on === service.id()));
  const advice = await Promise.all(checking.map((service) => service.check(setup, domain)));
  stopIfDropped(signal);
  check.advice.push(...advice.flat());
  return check;
}

/// Probes port 443 on the address among `expected` the domain points to, or else on the main address.
/// The main one is probed while the domain is looked up: it nearly always is the one.
/// Any other is probed once that first probe has ended.
/// Each probe holds the port's listener while it runs, and two at once would see each other's.
async function probePort(
  probes: Probes,
  expected: readonly IpAddr[],
  looking: Promise<IpAddr[]>,
  signal: AbortSignal | undefined,
): Promise<Port> {
  const main = expected[0];
  if (main === undefined) return "unknown";
  const first = probes.probe443(main, signal);
  // Handled here as well, for a lookup that fails before this probe's answer is used.
  first.catch(() => undefined);
  const resolved = await looking;
  const target = resolved.find((ip) => expected.includes(ip)) ?? main;
  if (target === main) return await first;
  await first.catch(() => undefined);
  return await probes.probe443(target, signal);
}

/// Certificate status for the domain.
/// With no domain, the server answers by address using its pinned certificate.
export type DomainStatus = "none" | "issuing" | "active" | "error";

export interface Problem {
  code: string;
  message: string;
}

/// Google sign-in, and what the Google OAuth client must allow.
export interface Google {
  enabled: boolean;
  /// The authorized redirect URI to add to the OAuth client in Google Cloud; null without a domain.
  redirect_uri: string | null;
}

/// Where moving the services to a new address stands.
export type ApplyStatus = "idle" | "running" | "done" | "failed";

export interface ApplyState {
  status: ApplyStatus;
  detail: string;
}

/// The server's domain, certificates and Google sign-in.
export interface DomainView {
  domain: string | null;
  status: DomainStatus;
  /// What browsers get: the domain's certificate, or the pinned one without a domain.
  certificate: CertInfo | null;
  /// SHA-256 of the pinned certificate, which connections by address get.
  fingerprint: string;
  public_ip: string;
  public_url: string;
  error: Problem | null;
  google: Google;
  /// The uploaded certificate, if any; it answers for the names it covers.
  custom_certificate: CertInfo | null;
  /// Keycloak, Vaultwarden and Zulip moving to a changed address in the background.
  apply: ApplyState;
  hostnames: HostnameView[];
  /// Core services that need the domain, such as Meetings.
  services: ServiceView[];
}

/// The redirect URI Google sends people back to: Keycloak's broker endpoint on the domain.
export function redirectUri(domain: string, realm: string): string {
  return `https://${domain}/kc/realms/${realm}/broker/google/endpoint`;
}

/// `settings::get::<T>(…).ok().flatten()`: the stored setting read with `serde_json::from_value`, `undefined`
/// when there is no database, it is missing, or serde refuses it.
async function setting<S extends z.ZodType>(app: AppState, key: string, schema: S): Promise<z.output<S> | undefined> {
  const db = app.dbIfAttached();
  if (db === undefined) return undefined;
  try {
    return await settings.get(db.sql, key, schema);
  } catch {
    return undefined;
  }
}

export async function google(app: AppState, domain: string | undefined): Promise<Google> {
  let enabled = false;
  let realm: string | undefined;
  if (app.dbIfAttached() !== undefined) {
    enabled = (await setting(app, GOOGLE_SETTING, bool())) ?? false;
    realm = await setting(app, REALM_SETTING, string());
  }
  return {
    enabled,
    redirect_uri: domain === undefined ? null : redirectUri(domain, realm ?? DEFAULT_REALM),
  };
}

export async function view(setup: Setup): Promise<DomainView> {
  const domain = setup.currentDomain();
  const resolver = setup.tls().resolver();
  let status: DomainStatus;
  let certificate: CertInfo | undefined;
  let error: Problem | undefined;
  if (domain === undefined) {
    status = "none";
    certificate = resolver.ownInfo();
    error = undefined;
  } else {
    const state = resolver.nameCert(domain);
    status = state.status;
    error = state.error === undefined ? undefined : { code: "certificate_failed", message: state.error };
    certificate = state.certificate;
  }
  // Evaluated in the order of the Rust struct expression.
  const googleView = await google(setup.app(), domain);
  const hostnames = setup.hostnameViews();
  const serviceList = await serviceViews(setup);
  const fingerprint = setup.tls().fingerprint();
  const publicIp = setup.address();
  const publicUrl = setup.public().baseUrl;
  const custom = resolver.custom();
  const apply = setup.apply().state();
  return {
    domain: domain ?? null,
    status,
    certificate: certificate ?? null,
    fingerprint,
    public_ip: publicIp,
    public_url: publicUrl,
    error: error ?? null,
    google: googleView,
    custom_certificate: custom ?? null,
    apply,
    hostnames,
    services: serviceList,
  };
}

/// `tokio::sync::Mutex<()>`: one holder at a time, the others wait in turn (first come, first served).
export class Turn {
  #held = false;
  readonly #waiters: Array<() => void> = [];

  /// Waits for the turn; the answer gives it back (the guard's drop in Rust).
  async lock(): Promise<() => void> {
    if (this.#held) {
      await new Promise<void>((wake) => {
        this.#waiters.push(wake);
      });
    } else {
      this.#held = true;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next === undefined) {
        this.#held = false;
      } else {
        next();
      }
    };
  }
}

/// The background job that moves the services to the current address; one runs at a time, the last change wins.
export class Apply {
  #generation = 0;
  #state: ApplyState = { status: "idle", detail: "" };
  readonly turn = new Turn();

  state(): ApplyState {
    return { status: this.#state.status, detail: this.#state.detail };
  }

  begin(detail: string): number {
    this.#generation += 1;
    this.#state = { status: "running", detail };
    return this.#generation;
  }

  /// Records the outcome of job `generation` (the detail, or the failure) unless a later change started another.
  finish(generation: number, outcome: string | SetupError): void {
    if (this.#generation === generation) {
      this.#state =
        outcome instanceof SetupError
          ? { status: "failed", detail: outcome.chain() }
          : { status: "done", detail: outcome };
    }
  }
}

/// Moves Keycloak, Vaultwarden and Zulip to the current public URL in the background,
/// then turns the domain services on and off as `wanted` says.
export function reconfigure(setup: Setup, wanted: Wanted): void {
  const detail = "moving sign-in, passwords and chat to the new address";
  spawnJob(setup, detail, (current) => reconfigureServices(current, wanted));
}

/// Turns the domain services on and off as `wanted` says, in the background; for the end of setup.
export function switchServices(setup: Setup, wanted: Wanted): void {
  const detail = "turning on the services that need the domain";
  spawnJob(setup, detail, async (current) => (await applyServices(current, wanted)).join("; "));
}

/// Runs `job` as the apply job, after the one before it.
function spawnJob(setup: Setup, detail: string, job: (setup: Setup) => Promise<string>): void {
  const generation = setup.apply().begin(detail);
  const run = async () => {
    const release = await setup.apply().turn.lock();
    try {
      let outcome: string | SetupError;
      try {
        outcome = await job(setup);
      } catch (error) {
        outcome = SetupError.from(error);
      }
      if (outcome instanceof SetupError) {
        log.warn("cannot apply the domain change", { error: outcome.chain() });
      }
      setup.apply().finish(generation, outcome);
    } finally {
      release();
    }
  };
  void run().catch((error: unknown) => {
    log.error("the domain change job failed", { error: String(error) });
  });
}

async function reconfigureServices(setup: Setup, wanted: Wanted): Promise<string> {
  const url = setup.public().baseUrl;
  await reconfigureIdentity(setup.app(), url);
  await upgrade.reconcile(setup);
  const done = [`services use ${url}`];
  done.push(...(await applyServices(setup, wanted)));
  return done.join("; ");
}

/// Points sign-in at `url` through omz-identity's `reconfigure`: Keycloak's client, redirect URIs, frontend URL,
/// Google sign-in's state and the passkey policy, whose relying party is the new domain.
async function reconfigureIdentity(app: AppState, url: string): Promise<void> {
  try {
    await peers.setPublicUrl(app, url);
  } catch (error) {
    throw SetupError.from(error);
  }
}

/// Rust's `BoxFuture` for [`DomainService`] methods: a promise.
export type BoxFuture<T> = Promise<T>;

/// The id of Meetings, the core service that `meetings` in `PUT /api/v1/server/domain` turns on.
export const MEET = "meet";

/// A core service that needs the domain, such as Meetings (`meet`).
/// Setting a domain can turn it on in the same step, and removing the domain turns it off.
/// Its owner registers it once with [`addService`].
/// Every method must be idempotent; they run in the background job that `apply` in the view follows.
export interface DomainService {
  /// Stable id, e.g. `meet`.
  id(): string;
  /// What people call it, e.g. `Meetings`.
  label(): string;
  /// Whether it is on now.
  enabled(setup: Setup): Promise<boolean>;
  /// Extra preflight advice for `domain`, e.g. that UDP 10000 must be open; never blocks `ready`.
  check(setup: Setup, domain: string): Promise<string[]>;
  /// Turns it on for `domain`: registers its service host, starts its containers. Throws a `SetupError`.
  enable(setup: Setup, domain: string): Promise<void>;
  /// Turns it off: stops its containers, unregisters its service host. Throws a `SetupError`.
  disable(setup: Setup): Promise<void>;
}

let SERVICES: DomainService[] = [];

/// Registers `service`, replacing one with the same id.
export function addService(service: DomainService): void {
  SERVICES = SERVICES.filter((known) => known.id() !== service.id());
  SERVICES.push(service);
}

export function services(): DomainService[] {
  return [...SERVICES];
}

/// Takes the service with id `id` out of the registry again; for tests only, which register fakes into this
/// process-wide registry and must leave it as they found it. The server never removes a service (nor did Rust).
export function removeService(id: string): void {
  SERVICES = SERVICES.filter((known) => known.id() !== id);
}

/// A domain service in the view.
export interface ServiceView {
  id: string;
  label: string;
  enabled: boolean;
}

export async function serviceViews(setup: Setup): Promise<ServiceView[]> {
  const views: ServiceView[] = [];
  for (const service of services()) {
    views.push({
      id: service.id(),
      label: service.label(),
      enabled: await service.enabled(setup),
    });
  }
  return views;
}

/// What the domain services should become in a change: on, off, or left as they are.
export class Wanted {
  constructor(
    readonly on: string[] = [],
    readonly off: string[] = [],
  ) {}

  /// Nothing on, nothing off (`Wanted::default()`).
  static default(): Wanted {
    return new Wanted([], []);
  }

  /// Every domain service off, for a removed domain.
  static allOff(): Wanted {
    return new Wanted(
      [],
      services().map((s) => s.id()),
    );
  }

  /// Meetings on or off as `asked`, else as `fallback` (on for a new domain), else unchanged.
  static meetings(asked: boolean | undefined, fallback: boolean | undefined): Wanted {
    switch (asked ?? fallback) {
      case true:
        return new Wanted([MEET], []);
      case false:
        return new Wanted([], [MEET]);
      case undefined:
        return Wanted.default();
    }
  }
}

/// Turns the domain services on and off as `wanted` says, for the current domain.
export async function applyServices(setup: Setup, wanted: Wanted): Promise<string[]> {
  const done: string[] = [];
  const domain = setup.currentDomain();
  for (const service of services()) {
    const id = service.id();
    if (wanted.on.some((on) => on === id) && domain !== undefined) {
      await service.enable(setup, domain);
      done.push(`${service.label()} on`);
    } else if (wanted.off.some((off) => off === id)) {
      await service.disable(setup);
      done.push(`${service.label()} off`);
    }
  }
  return done;
}
