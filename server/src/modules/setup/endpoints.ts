//! Where the daemon reaches the bundled services on K3s.
//! The first start creates their Services, reads back the cluster IPs or node ports
//! and saves the URLs to `server.toml`, so later starts read them without the cluster.
//! URLs already in the file are kept: clear one to look it up again. The loopback addresses v0.1.1 wrote, where
//! nothing listens on K3s, are dropped and looked up again.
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
/// and saves them to `path`.
export async function resolve(config: Config, path: string): Promise<void> {
  const dropped = dropV011Urls(config);
  const added = await lookup(config);
  if (added.length === 0 && dropped.length === 0) return;
  apply(config, added);
  save(path, dropped, added);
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

/// The entries `config` lacks for `service`, from where its ports are reached.
export function missing(config: Config, service: Bundled, endpoints: readonly Endpoint[]): Entry[] {
  const at = (name: string) => endpoints.find((endpoint) => endpoint.name === name)?.addr;
  const entries: Entry[] = [];
  const add = (unset: boolean, entry: Entry | undefined) => {
    if (unset && entry !== undefined) entries.push(entry);
  };
  const http = at("http");
  if (service === Bundled.Keycloak) {
    add(config.keycloak.url === undefined, http && ["keycloak", "url", `http://${http.toString()}/kc`]);
    const management = at("management");
    add(
      config.runtime.keycloakHealthUrl === undefined,
      management && ["runtime", "keycloak_health_url", `http://${management.toString()}/kc/health/ready`],
    );
  } else if (service === Bundled.Vaultwarden) {
    add(config.vault.url === undefined, http && ["vault", "url", `http://${http.toString()}/vault`]);
  } else {
    add(config.zulip.url === undefined, http && ["zulip", "url", `http://${http.toString()}`]);
  }
  return entries;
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
