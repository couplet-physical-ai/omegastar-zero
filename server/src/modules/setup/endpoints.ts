//! Where the daemon reaches the bundled services on K3s.
//! The first start creates their Services, reads back the cluster IPs or node ports
//! and saves the URLs to `server.toml`, so later starts read them without the cluster.
//! Each start reads the Services of the saved URLs again. A Service made anew has a new address, which replaces
//! the saved one. A Service not made yet, or a cluster that cannot be asked, keeps the saved URL.
//! The loopback addresses v0.1.1 wrote, where nothing listens on K3s, are dropped and looked up again.
//! A service that needs a host of its own goes into the service host registry with the address its runtime gives it.

import { existsSync } from "node:fs";

import {
  type AppState,
  type Config,
  dbg,
  type IpAddr,
  logger,
  parseIpAddr,
  toml,
} from "../../core/index.ts";
import { type Endpoint, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { SetupError } from "./error.ts";
import { readText, writePrivate } from "./files.ts";
import { detect, PublicIp } from "./host.ts";
import { type Entry as HostEntry, type Hostname, register } from "./hostnames.ts";
import { Bundled, shapes } from "./services.ts";

const log = logger("omz_setup::endpoints");

/// A `server.toml` entry: section, key and value.
export type Entry = [string, string, string];

/// Fills in the service URLs, Keycloak's health URL and the daemon's address that `config` lacks,
/// replaces the saved URLs whose Service moved, and saves them to `path`.
export async function resolve(config: Config, path: string): Promise<void> {
  const dropped = dropV011Urls(config);
  const changed = await refresh(config);
  apply(config, changed);
  const added = await lookup(config);
  if (changed.length === 0 && added.length === 0 && dropped.length === 0) return;
  apply(config, added);
  save(path, dropped, [...changed, ...added]);
}

/// The saved URLs whose Service K3s now reaches at another address, with one read of each such Service.
/// Nothing is created. A missing Service keeps its URL, since the reconcile creates it.
/// When K3s cannot be asked, every saved URL stays.
async function refresh(config: Config): Promise<Entry[]> {
  const kept = shapes().filter(([service]) => holds(config, service));
  if (kept.length === 0) return [];
  const runtime = Runtime.fromConfig(config);
  const read = await Promise.allSettled(kept.map(([, shape]) => runtime.findEndpoints(shape)));
  const changed: Entry[] = [];
  for (const [index, outcome] of read.entries()) {
    if (outcome.status === "rejected") {
      log.warn("cannot ask K3s where the services are, the saved URLs stay", {
        error: SetupError.from(outcome.reason).chain(),
      });
      return [];
    }
    const [service] = kept[index] ?? [];
    if (service === undefined) continue;
    for (const entry of moved(config, service, outcome.value)) {
      const [section, key, value] = entry;
      log.info("the service moved on K3s", {
        service: service.name(),
        key: dbg(`${section}.${key}`),
        old: dbg(saved(config, section, key)),
        new: dbg(value),
      });
      changed.push(entry);
    }
  }
  return changed;
}

/// Whether `config` holds a saved URL of `service`.
function holds(config: Config, service: Bundled): boolean {
  if (service === Bundled.Keycloak) {
    return config.keycloak.url !== undefined || config.runtime.keycloakHealthUrl !== undefined;
  }
  if (service === Bundled.Vaultwarden) return config.vault.url !== undefined;
  return config.zulip.url !== undefined;
}

/// The entries `config` lacks, from the machine's addresses and K3s.
async function lookup(config: Config): Promise<Entry[]> {
  const added: Entry[] = [];
  if (config.runtime.daemonAddress === undefined) {
    const found = daemonAddress(await detect(PublicIp.Skip));
    if (found !== undefined) added.push(["runtime", "daemon_address", found]);
  }
  if (lacksUrls(config)) {
    const runtime = Runtime.fromConfig(config);
    for (const [service, shape] of shapes()) {
      let endpoints: Endpoint[];
      try {
        endpoints = await runtime.endpoints(shape);
      } catch (error) {
        throw SetupError.from(error);
      }
      added.push(...missing(config, service, endpoints));
    }
  }
  for (const [section, key, value] of added) {
    log.info("found on K3s", { section: dbg(section), key: dbg(key), value: dbg(value) });
  }
  return added;
}

/// The ports v0.1.1 published its containers on, on the loopback.
const V011_PORTS = [8180, 8280, 8380];

/// Whether `url` is where v0.1.1 reached a container: the loopback at one of `V011_PORTS`.
export function isV011Loopback(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const port = parsed.port === "" ? undefined : Number(parsed.port);
  return loopback && port !== undefined && V011_PORTS.includes(port);
}

/// Clears the service URLs v0.1.1 left in `config` and names their sections.
export function dropV011Urls(config: Config): string[] {
  const urls = [
    ["keycloak", config.keycloak],
    ["vault", config.vault],
    ["zulip", config.zulip],
  ] as const;
  const dropped: string[] = [];
  for (const [section, service] of urls) {
    if (service.url !== undefined && isV011Loopback(service.url)) {
      log.info("dropped the v0.1.1 loopback service URL", { section: dbg(section) });
      service.url = undefined;
      dropped.push(section);
    }
  }
  return dropped;
}

/// Rust's `IpAddr::is_loopback`: `127.0.0.0/8` or `::1`.
function isLoopback(ip: IpAddr): boolean {
  return ip.includes(":") ? ip === "::1" : ip.startsWith("127.");
}

/// The machine's first address that is not the loopback, which pods reach the daemon at.
export function daemonAddress(hosts: readonly IpAddr[]): IpAddr | undefined {
  return hosts.find((ip) => !isLoopback(ip));
}

export function lacksUrls(config: Config): boolean {
  return (
    config.keycloak.url === undefined ||
    config.vault.url === undefined ||
    config.zulip.url === undefined ||
    config.runtime.keycloakHealthUrl === undefined
  );
}

/// The URL `config` holds at `section` and `key`.
function saved(config: Config, section: string, key: string): string | undefined {
  if (section === "keycloak" && key === "url") return config.keycloak.url;
  if (section === "vault" && key === "url") return config.vault.url;
  if (section === "zulip" && key === "url") return config.zulip.url;
  if (section === "runtime" && key === "keycloak_health_url") return config.runtime.keycloakHealthUrl;
  return undefined;
}

/// The URLs of `service`, from where its ports are reached.
function serviceUrls(service: Bundled, endpoints: readonly Endpoint[]): Entry[] {
  const at = (name: string) => endpoints.find((endpoint) => endpoint.name === name)?.addr.toString();
  const entries: Entry[] = [];
  const http = at("http");
  if (service === Bundled.Keycloak) {
    if (http !== undefined) entries.push(["keycloak", "url", `http://${http}/kc`]);
    const management = at("management");
    if (management !== undefined) {
      entries.push(["runtime", "keycloak_health_url", `http://${management}/kc/health/ready`]);
    }
  } else if (service === Bundled.Vaultwarden) {
    if (http !== undefined) entries.push(["vault", "url", `http://${http}/vault`]);
  } else if (http !== undefined) {
    entries.push(["zulip", "url", `http://${http}`]);
  }
  return entries;
}

/// The entries `config` lacks for `service`, from where its ports are reached.
export function missing(config: Config, service: Bundled, endpoints: readonly Endpoint[]): Entry[] {
  return serviceUrls(service, endpoints).filter(([section, key]) => saved(config, section, key) === undefined);
}

/// The saved URLs of `service` that differ from where its ports are reached now.
export function moved(config: Config, service: Bundled, endpoints: readonly Endpoint[]): Entry[] {
  return serviceUrls(service, endpoints).filter(([section, key, value]) => {
    const was = saved(config, section, key);
    return was !== undefined && was !== value;
  });
}

export function apply(config: Config, entries: readonly Entry[]): void {
  for (const [section, key, value] of entries) {
    if (section === "keycloak" && key === "url") config.keycloak.url = value;
    else if (section === "vault" && key === "url") config.vault.url = value;
    else if (section === "zulip" && key === "url") config.zulip.url = value;
    else if (section === "runtime" && key === "keycloak_health_url") config.runtime.keycloakHealthUrl = value;
    else if (section === "runtime" && key === "daemon_address") {
      config.runtime.daemonAddress = parseIpAddr(value) ?? undefined;
    }
  }
}

type Table = Record<string, unknown>;

function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/// Removes the `url` of each `dropped` section from the TOML file at `path`, then adds `entries`,
/// keeping everything else, mode 0600.
export function save(path: string, dropped: readonly string[], entries: readonly Entry[]): void {
  let table: Table;
  if (existsSync(path)) {
    const text = readText(path);
    let parsed: unknown;
    try {
      parsed = toml.parseToml(text);
    } catch (source) {
      throw new SetupError({ kind: "Toml", path, source });
    }
    table = isTable(parsed) ? parsed : {};
  } else {
    table = {};
  }
  for (const section of dropped) {
    const inner = table[section];
    if (isTable(inner)) delete inner["url"];
  }
  for (const [section, key, value] of entries) {
    if (!Object.hasOwn(table, section)) table[section] = {};
    const inner = table[section];
    if (isTable(inner)) inner[key] = value;
  }
  writePrivate(path, new TextEncoder().encode(toml.toTomlString(table)));
}

/// Serves `spec` as `service` through the service host registry.
/// With a domain, the host is `<prefix>.<domain>`. Without one, the service uses a dedicated port.
/// The upstream is the cluster IP or node port where K3s runs the port.
///
/// HTTP handlers pass the request's `signal`.
/// When the client goes away, Rust drops the handler future. The running `kubectl` is killed.
/// No later work starts. The call rejects with the unchanged signal reason.
export async function serveOnHost(
  state: AppState,
  service: string,
  prefix: string,
  spec: ServiceSpec,
  port: string,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<HostEntry> {
  const { signal } = options;
  let endpoints: Endpoint[];
  try {
    endpoints = await Runtime.fromConfig(state.config()).endpoints(spec, { signal });
  } catch (error) {
    if (signal?.aborted === true && error === signal.reason) throw error;
    throw SetupError.from(error);
  }
  signal?.throwIfAborted();
  const found = upstream(endpoints, port);
  if (found === undefined) {
    throw new SetupError({ kind: "Invalid", code: "unknown_port", message: `${spec.name} has no port named ${port}` });
  }
  const hostname: Hostname = { service, prefix, upstream: found, port: undefined };
  return register(state, hostname);
}

/// The registry's `host:port` for the endpoint named `port`.
export function upstream(endpoints: readonly Endpoint[], port: string): string | undefined {
  return endpoints.find((endpoint) => endpoint.name === port)?.addr.toString();
}
