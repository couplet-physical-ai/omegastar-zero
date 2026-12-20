//! The daemon's configuration: `server.toml` first, then `OMZ_*` environment overrides.

import { logger } from "./log.ts";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { Acme, ACME_TOML } from "./acme.ts";
import { parseIpAddr, SocketAddr, type IpAddr } from "./net.ts";
import { camel, decodeToml, fromString, struct, u16, unitEnum } from "./toml.ts";

export const DEFAULT_PATH = "/etc/omegastar-zero/server.toml";
export const DEFAULT_DATA_DIR = "/var/lib/omegastar-zero";

/// The K3s cluster's credentials file when `k3s_config` is unset.
export const K3S_CONFIG = "/etc/rancher/k3s/k3s.yaml";
/// K3s's default pod network, which Zulip trusts as proxies when `pod_network` is unset.
export const K3S_POD_NETWORK = "10.42.0.0/16";
/// Keycloak's readiness URL on its management port, until setup reads its Service.
export const KEYCLOAK_HEALTH_URL = "http://127.0.0.1:9180/kc/health/ready";
/// The push bouncer's port.
export const BOUNCER_PORT = 7445;
/// The port of the daemon's plain HTTP listener for service modules and engines, when `internal_port` is unset.
export const INTERNAL_PORT = 7480;
/// The name pods resolve to the daemon's address, through a host alias.
export const DAEMON_HOST = "host.containers.internal";

/// How the daemon reaches services in the K3s namespace: `cluster_ip` uses Services' cluster IPs by default.
/// `node_port` uses node ports on `node_address` when the daemon runs outside the cluster.
export type Access = "cluster_ip" | "node_port";

const HIDDEN = "Secret(***)";

/// A credential that never shows up in inspection output, JSON or logs.
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  expose(): string {
    return this.#value;
  }

  equals(other: Secret | null | undefined): boolean {
    return other instanceof Secret && other.#value === this.#value;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return HIDDEN;
  }
}

/// A bundled service reached over the local network, with its admin credentials.
export interface Service {
  url?: string;
  adminUser?: string;
  adminPassword?: Secret;
}

/// The `[runtime]` section: the K3s cluster the services run on.
export class Runtime {
  /// The cluster's credentials file, `K3S_CONFIG` when unset.
  k3sConfig?: string;
  /// The namespace the services live in, `omz` when unset.
  namespace?: string;
  /// How the daemon reaches the services.
  access: Access = "cluster_ip";
  /// With `access = "node_port"`: the node address the daemon dials, `127.0.0.1` when unset.
  nodeAddress?: IpAddr;
  /// The daemon's address as pods see it, for Zulip's trusted proxies, the bouncer and the modules.
  /// Unset means the machine's first non-virtual IPv4 address.
  daemonAddress?: IpAddr;
  /// The pod network, which Zulip trusts as proxies; K3s's default `10.42.0.0/16` when unset.
  podNetwork?: string;
  /// The storage class of the volume claims; unset uses the cluster default, `local-path` on K3s.
  storageClass?: string;
  /// The `k3s` executable, `k3s` on the `PATH` when unset.
  k3s?: string;
  /// Keycloak's readiness URL, on its management port; derived from the runtime when unset.
  keycloakHealthUrl?: string;

  /// Applies `OMZ_K3S_CONFIG` and `OMZ_NAMESPACE`.
  applyEnv(env: (name: string) => string | undefined): void {
    this.k3sConfig = env("OMZ_K3S_CONFIG") ?? this.k3sConfig;
    this.namespace = env("OMZ_NAMESPACE") ?? this.namespace;
  }

  /// The K3s namespace, `omz` when unset.
  namespaceOrDefault(): string {
    return this.namespace ?? "omz";
  }

  /// The pod network, `K3S_POD_NETWORK` when unset.
  podNetworkOrDefault(): string {
    return this.podNetwork ?? K3S_POD_NETWORK;
  }

  /// The K3s credentials file, `K3S_CONFIG` when unset.
  k3sConfigPath(): string {
    return this.k3sConfig ?? K3S_CONFIG;
  }

  clone(): Runtime {
    return Object.assign(new Runtime(), this);
  }
}

/// The `[bouncer]` section: the push bouncer Zulip calls.
export interface Bouncer {
  /// The address the daemon serves the bouncer on; derived from the runtime when unset.
  listen?: SocketAddr;
  /// The bouncer's URL as Zulip reaches it; derived from the runtime when unset.
  url?: string;
}

/// The `[services]` section: where service modules and engines reach the daemon.
export interface Services {
  /// The port of the daemon's plain HTTP listener on the loopback and on `daemon_address`.
  /// `INTERNAL_PORT` when unset.
  internalPort: number;
}

/// Why the configuration could not be loaded.
export class ConfigError extends Error {
  override name = "ConfigError";
  readonly kind: "read" | "parse" | "env";
  readonly path?: string;
  readonly var?: string;

  private constructor(kind: "read" | "parse" | "env", message: string, cause: unknown, path?: string, variable?: string) {
    super(message, { cause });
    this.kind = kind;
    this.path = path;
    this.var = variable;
  }

  /// `cannot read <path>`.
  static read(path: string, cause: unknown): ConfigError {
    return new ConfigError("read", `cannot read ${path}`, cause, path);
  }

  /// `invalid config file <path>`.
  static parse(path: string, cause: unknown): ConfigError {
    return new ConfigError("parse", `invalid config file ${path}`, cause, path);
  }

  /// `invalid <VAR>`.
  static env(variable: string, cause: unknown): ConfigError {
    return new ConfigError("env", `invalid ${variable}`, cause, undefined, variable);
  }
}

/// The daemon's configuration: `server.toml` first, then `OMZ_*` environment overrides.
export class Config {
  listen: SocketAddr = SocketAddr.of("0.0.0.0", 7443);
  /// PEM certificate chain; when unset with `tlsKey`, a self-signed pair lives in `dataDir/tls`.
  tlsCert?: string;
  tlsKey?: string;
  databaseUrl?: Secret;
  setupToken?: Secret;
  /// Public DNS name; unset means the server is reached by IP with a pinned certificate.
  domain?: string;
  dataDir: string = DEFAULT_DATA_DIR;
  /// Built web app to serve at `/`; unset serves the API only.
  webDir?: string;
  keycloak: Service = {};
  vault: Service = {};
  zulip: Service = {};
  acme: Acme = new Acme();
  /// The namespace of the K3s cluster the bundled services run in.
  runtime: Runtime = new Runtime();
  /// The push bouncer Zulip calls, which the daemon serves.
  bouncer: Bouncer = {};
  /// How service modules and engines reach the daemon.
  services: Services = { internalPort: INTERNAL_PORT };

  static default(): Config {
    return new Config();
  }

  /// Reads `path` (a missing file means all defaults) and applies the process environment.
  static load(path: string): Config {
    return Config.loadWith(path, (name) => process.env[name]);
  }

  /// Like `Config.load`, reading overrides from `env` instead of the process environment.
  static loadWith(path: string, env: (name: string) => string | undefined): Config {
    let text: string;
    try {
      // `fs::read_to_string` keeps a byte order mark; the TOML lexer skips it, and error columns count it.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    } catch (error) {
      if (!isNotFound(error)) throw ConfigError.read(path, error);
      text = "";
    }
    let config: Config;
    try {
      config = decodeToml(text, CONFIG_TOML);
    } catch (error) {
      throw ConfigError.parse(path, error);
    }
    config.applyEnv(env);
    config.domain = namedDomain(config.domain);
    return config;
  }

  private applyEnv(env: (name: string) => string | undefined): void {
    const listen = env("OMZ_LISTEN");
    if (listen !== undefined) {
      const parsed = SocketAddr.parse(listen);
      if (parsed === null) throw ConfigError.env("OMZ_LISTEN", new Error("invalid socket address syntax"));
      this.listen = parsed;
    }
    this.tlsCert = env("OMZ_TLS_CERT") ?? this.tlsCert;
    this.tlsKey = env("OMZ_TLS_KEY") ?? this.tlsKey;
    this.databaseUrl = secret(env("OMZ_DATABASE_URL")) ?? this.databaseUrl;
    this.setupToken = secret(env("OMZ_SETUP_TOKEN")) ?? this.setupToken;
    this.domain = env("OMZ_DOMAIN") ?? this.domain;
    this.dataDir = env("OMZ_DATA_DIR") ?? this.dataDir;
    this.webDir = env("OMZ_WEB_DIR") ?? this.webDir;
    applyServiceEnv(this.keycloak, "KEYCLOAK", env);
    applyServiceEnv(this.vault, "VAULT", env);
    applyServiceEnv(this.zulip, "ZULIP", env);
    this.acme.applyEnv(env);
    this.runtime.applyEnv(env);
  }

  /// Keycloak's readiness URL: `[runtime] keycloak_health_url`, else `KEYCLOAK_HEALTH_URL`.
  keycloakHealthUrl(): string {
    return this.runtime.keycloakHealthUrl ?? KEYCLOAK_HEALTH_URL;
  }

  /// Where the push bouncer listens: `[bouncer] listen`, else the daemon's address.
  /// Without one, every address.
  bouncerListen(): SocketAddr {
    return this.bouncer.listen ?? SocketAddr.of(this.runtime.daemonAddress ?? "0.0.0.0", BOUNCER_PORT);
  }

  /// The push bouncer's URL as Zulip reaches it: `[bouncer] url`, else `DAEMON_HOST`, which the chat pod
  /// gets as a host alias for the daemon's address.
  bouncerUrl(): string {
    return this.bouncer.url ?? `http://${DAEMON_HOST}:${BOUNCER_PORT}`;
  }

  /// A deep copy.
  clone(): Config {
    const copy = Object.assign(new Config(), this);
    copy.keycloak = { ...this.keycloak };
    copy.vault = { ...this.vault };
    copy.zulip = { ...this.zulip };
    copy.acme = this.acme.clone();
    copy.runtime = this.runtime.clone();
    copy.bouncer = { ...this.bouncer };
    copy.services = { ...this.services };
    return copy;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function secret(value: string | undefined): Secret | undefined {
  return value === undefined ? undefined : new Secret(value);
}

function applyServiceEnv(service: Service, name: string, env: (name: string) => string | undefined): void {
  service.url = env(`OMZ_${name}_URL`) ?? service.url;
  service.adminUser = env(`OMZ_${name}_ADMIN_USER`) ?? service.adminUser;
  service.adminPassword = secret(env(`OMZ_${name}_ADMIN_PASSWORD`)) ?? service.adminPassword;
}

/// Rust's `char::is_whitespace`, for `str::trim`.
const RUST_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const TRIM = new RegExp(`^${RUST_SPACE}+|${RUST_SPACE}+$`, "gu");

/// A domain that is empty or an IP address, with or without a port, is no domain: Let's Encrypt cannot
/// certify an address, so the server keeps its pinned certificate.
function namedDomain(domain: string | undefined): string | undefined {
  if (domain === undefined) return undefined;
  const text = domain.replace(TRIM, "");
  const bare = text.replace(/^\[+/, "").replace(/\]+$/, "");
  const address = SocketAddr.parse(text) !== null || parseIpAddr(bare) !== null;
  if (address) {
    logger("omz_core::config").warn("the domain is an IP address, so the server keeps its pinned certificate", {
      domain: text,
    });
  }
  return !address && text !== "" ? domain : undefined;
}

// ---- TOML decoding: `Config`'s `Deserialize` (`#[serde(default, deny_unknown_fields)]` on every struct) ----

const str = z.string().optional();
const secretText = z.string().transform((text) => new Secret(text)).optional();
const ip = fromString(parseIpAddr, "IP address").optional();
const socket = fromString((text) => SocketAddr.parse(text), "socket address").optional();
const service = struct({ url: str, admin_user: str, admin_password: secretText }, true).transform(camel).optional();
const runtime = struct(
  {
    k3s_config: str,
    namespace: str,
    access: unitEnum(["cluster_ip", "node_port"]).optional(),
    node_address: ip,
    daemon_address: ip,
    pod_network: str,
    storage_class: str,
    k3s: str,
    keycloak_health_url: str,
  },
  true,
);

const CONFIG_TOML = struct(
  {
    listen: socket,
    tls_cert: str,
    tls_key: str,
    database_url: secretText,
    setup_token: secretText,
    domain: str,
    data_dir: str,
    web_dir: str,
    keycloak: service,
    vault: service,
    zulip: service,
    acme: ACME_TOML.optional(),
    runtime: runtime.transform((t) => Object.assign(new Runtime(), camel(t))).optional(),
    bouncer: struct({ listen: socket, url: str }, true).transform(camel).optional(),
    services: struct({ internal_port: u16.default(INTERNAL_PORT) }, true).transform(camel).optional(),
  },
  true,
).transform((t) => Object.assign(new Config(), camel(t)));
