//! Keycloak, Vaultwarden and the Zulip pod: what they run on K3s, start-up and health checks.

import { type Config, DAEMON_HOST, dbg, type HttpClient, type IpAddr, logger, Secret, SocketAddr } from "../../core/index.ts";
import {
  type Applied,
  Container,
  type HostAlias,
  type Mount,
  type Policy,
  type Port,
  Probe,
  Runtime,
  RuntimeError,
  type ServiceSpec,
  type Fault,
  type Target,
  images,
  Watch,
  ZULIP,
} from "../../lib/runtime/index.ts";
import type { Dsn } from "./database.ts";
import { SetupError } from "./error.ts";
import { KEYCLOAK_URL, type Secrets, VAULT_URL, ZULIP_URL } from "./serverfile.ts";

const log = logger("omz_setup::services");

/// The Keycloak Deployment.
export const KEYCLOAK_SERVICE = "omz-keycloak";
export const VAULTWARDEN_SERVICE = "omz-vaultwarden";
/// The chat pod: Zulip with its redis, memcached and rabbitmq, and Zulip's hostname.
export const CHAT_SERVICE: string = ZULIP.service;
/// The Zulip server container in the chat pod, which the chat module runs `manage.py` in.
export const ZULIP_CONTAINER: string = ZULIP.container;
const VAULT_VOLUME = "omz-vault-data";
const ZULIP_VOLUME = "omz-zulip-data";

/// 15 minutes.
const HEALTH_LIMIT_MS = 15 * 60 * 1000;
/// The pause between two health checks of one wait.
const POLL_MS = 1000;

/// How the outside world reaches the server: by address and port, or by domain on 443.
export class Public {
  /// `https://203.0.113.7:7443` or `https://work.example.com`.
  readonly baseUrl: string;
  /// Zulip's `EXTERNAL_HOST`: `203.0.113.7:7443` or `work.example.com`.
  readonly host: string;

  constructor(domain: string | undefined, address: IpAddr, listenPort: number) {
    const host = domain ?? SocketAddr.of(address, listenPort).toString();
    this.baseUrl = `https://${host}`;
    this.host = host;
  }

  /// Rust's `Public::new`.
  static new(domain: string | undefined, address: IpAddr, listenPort: number): Public {
    return new Public(domain, address, listenPort);
  }

  equals(other: Public): boolean {
    return this.baseUrl === other.baseUrl && this.host === other.host;
  }
}

/// Everything the containers are configured with.
export interface ServiceEnv {
  dsn: Dsn;
  secrets: Secrets;
  keycloakAdmin: Secret;
  vaultToken: Secret;
  public: Public;
  /// Zulip settings that make the daemon its push notification bouncer.
  push: [string, string][];
}

/// Where the services sit on the cluster, inside their configuration.
export class Placement {
  /// Where the services listen: every address of the pod.
  readonly bind: string;
  /// Zulip's `LOADBALANCER_IPS`: who may set `X-Forwarded-For`.
  readonly proxies: string;
  /// The daemon's address, which the chat pod reaches as `DAEMON_HOST`.
  readonly daemon: IpAddr | undefined;

  constructor(config: Config) {
    const runtime = config.runtime;
    const proxies = ["127.0.0.1", runtime.podNetworkOrDefault()];
    if (runtime.daemonAddress !== undefined) proxies.push(runtime.daemonAddress);
    this.bind = "0.0.0.0";
    this.proxies = proxies.join(",");
    this.daemon = runtime.daemonAddress;
  }

  /// Rust's `Placement::new`.
  static new(config: Config): Placement {
    return new Placement(config);
  }
}

function plain(pairs: [string, string][]): [string, string][] {
  return pairs.map(([key, value]) => [key, value]);
}

function secret(key: string, value: string): [string, Secret] {
  return [key, new Secret(value)];
}

function port(name: string, number: number): Port {
  return { name, port: number };
}

function mount(volume: string, path: string): Mount {
  return { volume, path };
}

/// A service with its name and ports but no containers yet.
function shape(name: string, ports: Port[]): ServiceSpec {
  return { name, hostname: undefined, containers: [], ports, volumes: [], hostAliases: [] };
}

function keycloakShape(): ServiceSpec {
  return shape(KEYCLOAK_SERVICE, [port("http", 8180), port("management", 9180)]);
}

function vaultwardenShape(): ServiceSpec {
  return shape(VAULTWARDEN_SERVICE, [port("http", 8280)]);
}

function chatShape(): ServiceSpec {
  const spec = shape(CHAT_SERVICE, [port("http", 80)]);
  spec.hostname = CHAT_SERVICE;
  return spec;
}

/// The three services with their names, ports and containers' names and images but no configuration:
/// enough to find where they are reached, read their health and logs.
export function shapes(): [Bundled, ServiceSpec][] {
  return Bundled.ALL.map((service) => [service, service.shape()]);
}

export function keycloak(env: ServiceEnv, at: Placement): ServiceSpec {
  const jdbc = env.dsn.jdbcUrl();
  const container = new Container("keycloak", images.KEYCLOAK);
  container.args = ["start"];
  container.env = plain([
    ["KC_DB", "postgres"],
    ["KC_DB_URL", jdbc],
    ["KC_DB_USERNAME", env.dsn.user],
    ["KC_DB_SCHEMA", "keycloak"],
    ["KC_HTTP_ENABLED", "true"],
    ["KC_HTTP_HOST", at.bind],
    ["KC_HTTP_PORT", "8180"],
    ["KC_HTTP_RELATIVE_PATH", "/kc"],
    ["KC_HTTP_MANAGEMENT_PORT", "9180"],
    ["KC_HEALTH_ENABLED", "true"],
    ["KC_METRICS_ENABLED", "false"],
    ["KC_PROXY_HEADERS", "xforwarded"],
    ["KC_HOSTNAME_STRICT", "false"],
    ["KC_CACHE", "local"],
    ["KC_BOOTSTRAP_ADMIN_USERNAME", "admin"],
    ["JAVA_OPTS_KC_HEAP", "-XX:MaxRAMPercentage=70 -XX:InitialRAMPercentage=20"],
  ]);
  container.secretEnv = [
    secret("KC_DB_PASSWORD", env.dsn.password),
    secret("KC_BOOTSTRAP_ADMIN_PASSWORD", env.keycloakAdmin.expose()),
  ];
  container.readiness = Probe.Http({ port: 9180, path: "/kc/health/ready" });
  container.memoryMib = 2048;
  const spec = keycloakShape();
  spec.containers = [container];
  return spec;
}

export function vaultwarden(env: ServiceEnv, at: Placement): ServiceSpec {
  const domain = `${env.public.baseUrl}/vault`;
  const container = new Container("vaultwarden", images.VAULTWARDEN);
  container.env = plain([
    ["DATABASE_MAX_CONNS", "5"],
    ["ROCKET_ADDRESS", at.bind],
    ["ROCKET_PORT", "8280"],
    ["DOMAIN", domain],
    ["SIGNUPS_ALLOWED", "false"],
    ["INVITATIONS_ALLOWED", "true"],
    ["WEB_VAULT_ENABLED", "true"],
    ["SHOW_PASSWORD_HINT", "false"],
    ["IP_HEADER", "X-Forwarded-For"],
    ["LOG_LEVEL", "info"],
  ]);
  container.secretEnv = [
    secret("DATABASE_URL", env.dsn.vaultwardenUrl()),
    secret("ADMIN_TOKEN", env.vaultToken.expose()),
  ];
  container.mounts = [mount(VAULT_VOLUME, "/data")];
  container.readiness = Probe.Http({ port: 8280, path: "/vault/alive" });
  container.memoryMib = 512;
  const spec = vaultwardenShape();
  spec.containers = [container];
  spec.volumes = [{ name: VAULT_VOLUME, sizeGib: 5 }];
  return spec;
}

const REDIS_SCRIPT =
  'printf "bind 127.0.0.1\\nrequirepass %s\\nsave \\"\\"\\nappendonly no\\n" "$REDIS_PASSWORD" > /etc/redis.conf; exec redis-server /etc/redis.conf';
const MEMCACHED_SCRIPT =
  'echo "mech_list: plain" > "$SASL_CONF_PATH"; echo "zulip@$HOSTNAME:$MEMCACHED_PASSWORD" > "$MEMCACHED_SASL_PWDB"; echo "zulip@localhost:$MEMCACHED_PASSWORD" >> "$MEMCACHED_SASL_PWDB"; exec memcached -S -l 127.0.0.1 -m 128';

function shell(script: string): string[] {
  return ["sh", "-euc", script];
}

/// Zulip's caches, which it reaches on the pod's loopback.
function chatCaches(secrets: Secrets): [Container, Container, Container] {
  const redis = new Container("zulip-redis", images.REDIS);
  redis.args = shell(REDIS_SCRIPT);
  redis.secretEnv = [secret("REDIS_PASSWORD", secrets.redis_password)];
  redis.memoryMib = 256;
  const memcached = new Container("zulip-memcached", images.MEMCACHED);
  memcached.args = shell(MEMCACHED_SCRIPT);
  memcached.env = plain([
    ["SASL_CONF_PATH", "/home/memcache/memcached.conf"],
    ["MEMCACHED_SASL_PWDB", "/home/memcache/memcached-sasl-db"],
  ]);
  memcached.secretEnv = [secret("MEMCACHED_PASSWORD", secrets.memcached_password)];
  memcached.memoryMib = 256;
  const rabbitmq = new Container("zulip-rabbitmq", images.RABBITMQ);
  rabbitmq.env = plain([
    ["RABBITMQ_DEFAULT_USER", "zulip"],
    ["RABBITMQ_NODENAME", "rabbit@localhost"],
  ]);
  rabbitmq.secretEnv = [secret("RABBITMQ_DEFAULT_PASS", secrets.rabbitmq_password)];
  rabbitmq.memoryMib = 512;
  return [redis, memcached, rabbitmq];
}

function zulipServer(env: ServiceEnv, at: Placement): Container {
  const secrets = env.secrets;
  const dbPort = String(env.dsn.port);
  const sslmode = env.dsn.sslmode ?? "prefer";
  const custom = 'import os; os.environ["PGOPTIONS"] = "-c search_path=zulip,public"';
  const container = new Container(ZULIP_CONTAINER, images.ZULIP);
  container.env = plain([
    ["DB_HOST", env.dsn.host],
    ["DB_HOST_PORT", dbPort],
    ["DB_NAME", env.dsn.database],
    ["DB_USER", env.dsn.user],
    ["REMOTE_POSTGRES_SSLMODE", sslmode],
    ["PGOPTIONS", "-c search_path=zulip,public"],
    ["ZULIP_CUSTOM_SETTINGS", custom],
    ["SETTING_RABBITMQ_HOST", "127.0.0.1"],
    ["SETTING_REDIS_HOST", "127.0.0.1"],
    ["SETTING_MEMCACHED_LOCATION", "127.0.0.1:11211"],
    ["SETTING_EXTERNAL_HOST", env.public.host],
    ["SETTING_ZULIP_ADMINISTRATOR", "admin@example.com"],
    ["SETTING_FAKE_EMAIL_DOMAIN", "chat.omz.invalid"],
    ["SETTING_EMAIL_HOST", ""],
    ["ZULIP_AUTH_BACKENDS", "EmailAuthBackend"],
    ["DISABLE_HTTPS", "True"],
    ["SSL_CERTIFICATE_GENERATION", "self-signed"],
    ["LOADBALANCER_IPS", at.proxies],
    ["TRUST_GATEWAY_IP", "True"],
    ["QUEUE_WORKERS_MULTIPROCESS", "False"],
    ["AUTO_BACKUP_ENABLED", "False"],
  ]);
  container.secretEnv = [
    secret("SECRETS_postgres_password", env.dsn.password),
    secret("SECRETS_rabbitmq_password", secrets.rabbitmq_password),
    secret("SECRETS_redis_password", secrets.redis_password),
    secret("SECRETS_memcached_password", secrets.memcached_password),
    secret("SECRETS_secret_key", secrets.zulip_key),
  ];
  for (const [key, value] of env.push) {
    if (key.startsWith("SECRETS_")) {
      container.secretEnv.push(secret(key, value));
    } else {
      container.env.push([key, value]);
    }
  }
  container.mounts = [mount(ZULIP_VOLUME, "/data")];
  container.readiness = Probe.Tcp({ port: 80 });
  container.memoryMib = 4096;
  return container;
}

/// The chat pod: the caches first, then Zulip, under the hostname `omz-chat`.
export function chat(env: ServiceEnv, at: Placement): ServiceSpec {
  const spec = chatShape();
  spec.containers = [...chatCaches(env.secrets)];
  spec.containers.push(zulipServer(env, at));
  spec.volumes = [{ name: ZULIP_VOLUME, sizeGib: 20 }];
  const aliases: HostAlias[] = [];
  if (at.daemon !== undefined) aliases.push({ ip: at.daemon, hostnames: [DAEMON_HOST] });
  spec.hostAliases = aliases;
  return spec;
}

type BundledId = "keycloak" | "vaultwarden" | "zulip";

/// One of the bundled services. Rust's `Copy` enum: the three values are singletons, so `===` compares them.
export class Bundled {
  static readonly Keycloak: Bundled = new Bundled("Keycloak");
  static readonly Vaultwarden: Bundled = new Bundled("Vaultwarden");
  static readonly Zulip: Bundled = new Bundled("Zulip");
  static readonly ALL: readonly Bundled[] = [Bundled.Keycloak, Bundled.Vaultwarden, Bundled.Zulip];

  private constructor(readonly kind: "Keycloak" | "Vaultwarden" | "Zulip") {}

  name(): string {
    return this.kind;
  }

  /// The container whose output explains a failed start.
  target(): Target {
    switch (this.kind) {
      case "Keycloak":
        return { service: KEYCLOAK_SERVICE, container: "keycloak" };
      case "Vaultwarden":
        return { service: VAULTWARDEN_SERVICE, container: "vaultwarden" };
      case "Zulip":
        return ZULIP;
    }
  }

  /// The service without its configuration: names, ports, and each container's name and image.
  shape(): ServiceSpec {
    let spec: ServiceSpec;
    let containers: [string, string][];
    switch (this.kind) {
      case "Keycloak":
        spec = keycloakShape();
        containers = [["keycloak", images.KEYCLOAK]];
        break;
      case "Vaultwarden":
        spec = vaultwardenShape();
        containers = [["vaultwarden", images.VAULTWARDEN]];
        break;
      case "Zulip":
        spec = chatShape();
        containers = [
          ["zulip-redis", images.REDIS],
          ["zulip-memcached", images.MEMCACHED],
          ["zulip-rabbitmq", images.RABBITMQ],
          [ZULIP_CONTAINER, images.ZULIP],
        ];
        break;
    }
    spec.containers = containers.map(([name, image]) => new Container(name, image));
    return spec;
  }

  /// Its id in the API: `keycloak`, `vaultwarden` or `zulip`.
  id(): BundledId {
    switch (this.kind) {
      case "Keycloak":
        return "keycloak";
      case "Vaultwarden":
        return "vaultwarden";
      case "Zulip":
        return "zulip";
    }
  }

  static fromId(id: string): Bundled | undefined {
    return Bundled.ALL.find((service) => service.id() === id);
  }

  /// The service's spec for `env` on the runtime of `config`.
  spec(env: ServiceEnv, config: Config): ServiceSpec {
    const at = new Placement(config);
    switch (this.kind) {
      case "Keycloak":
        return keycloak(env, at);
      case "Vaultwarden":
        return vaultwarden(env, at);
      case "Zulip":
        return chat(env, at);
    }
  }

  /// Where the daemon reaches it: the configured URL, else the loopback default.
  url(config: Config): string {
    switch (this.kind) {
      case "Keycloak":
        return config.keycloak.url ?? KEYCLOAK_URL;
      case "Vaultwarden":
        return config.vault.url ?? VAULT_URL;
      case "Zulip":
        return config.zulip.url ?? ZULIP_URL;
    }
  }

  /// The URL its health check answers on, from the configured service URLs.
  healthUrl(config: Config): string {
    switch (this.kind) {
      case "Keycloak":
        return config.keycloakHealthUrl();
      case "Vaultwarden":
        return `${trimEndSlashes(config.vault.url ?? VAULT_URL)}/alive`;
      case "Zulip":
        return `${trimEndSlashes(config.zulip.url ?? ZULIP_URL)}/health`;
    }
  }

  /// The `Host` its health check sends. Zulip answers 400 to a host it does not know, such as a K3s
  /// Service's cluster IP, and always knows `localhost`.
  healthHost(): string | undefined {
    switch (this.kind) {
      case "Zulip":
        return "localhost";
      case "Keycloak":
      case "Vaultwarden":
        return undefined;
    }
  }

  /// Rust's `Debug`: the variant name.
  toString(): string {
    return this.kind;
  }

  toJSON(): string {
    return this.kind;
  }
}

/// `str::trim_end_matches('/')`.
function trimEndSlashes(text: string): string {
  return text.replace(/\/+$/, "");
}

/// What a request-bound caller passes so that its commands stop when the request goes away, as the dropped
/// future stopped them in Rust (`kill_on_drop`). Background callers pass nothing.
export interface Cancel {
  signal?: AbortSignal | undefined;
}

/// Starts or replaces one bundled service as `policy` says.
export async function start(
  config: Config,
  service: Bundled,
  env: ServiceEnv,
  policy: Policy,
  options: Cancel = {},
): Promise<Applied> {
  const runtime = Runtime.fromConfig(config);
  let applied: Applied;
  try {
    applied = await runtime.ensure(service.spec(env, config), policy, { signal: options.signal });
  } catch (error) {
    throw SetupError.from(error);
  }
  log.info("started", { service: dbg(service.name()), applied });
  return applied;
}

/// What `waitHealthy` takes besides the request's signal.
export interface WaitOptions extends Cancel {
  /// Hears what the wait waits for each time that changes, such as
  /// `0 of 1 pods ready (zulip: ContainerCreating)`: for a step's progress detail.
  progress?: ((detail: string) => void) | undefined;
}

/// Waits until the service's rollout is done, then polls its health URL.
/// It waits for a 2xx answer while the same new pod is the only one its Service sends to,
/// so the answer cannot come from the pod being replaced.
///
/// A pod that cannot start fails the wait at once:
/// a container that keeps stopping, an image the node cannot download, a pod no node takes.
/// The error says what is wrong and what to do, with the container's last log lines.
/// Otherwise it gives up after 15 minutes with what it waited for and the container's last log lines.
/// With a `signal`, it stops between polls once the signal is aborted (throwing its reason).
/// That matches the dropped future, which stopped at its next `.await`.
export async function waitHealthy(
  http: HttpClient,
  config: Config,
  service: Bundled,
  options: WaitOptions = {},
): Promise<void> {
  const { signal } = options;
  const runtime = Runtime.fromConfig(config);
  const watch = new Watch();
  const started = performance.now();
  let told: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const answer = await probe(http, config, runtime, service, watch, signal);
    signal?.throwIfAborted();
    if (answer.ok) {
      log.info("healthy", {
        service: dbg(service.name()),
        pod: dbg(answer.pod),
        seconds: Math.floor((performance.now() - started) / 1000),
      });
      return;
    }
    if (answer.failing !== undefined) {
      throw await failing(runtime, service, answer.failing, signal);
    }
    const waiting = answer.waiting;
    if (waiting !== told) {
      told = waiting;
      options.progress?.(waiting);
    }
    if (performance.now() - started > HEALTH_LIMIT_MS) {
      const logs = await runtime.logs(service.target(), 40, { signal });
      throw new SetupError({
        kind: "Unhealthy",
        service: service.name(),
        seconds: HEALTH_LIMIT_MS / 1000,
        logs: ` (${waiting}); last log lines:\n${logs}`,
      });
    }
    await pause(POLL_MS, signal);
  }
}

/// `tokio::time::sleep`, ended early by `signal` (the caller then sees the abort at its next check).
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    await Bun.sleep(ms);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/// The error a failing rollout ends the wait with: what is wrong and what to do.
/// The last log lines follow, of the container at fault or else of the service's main one.
async function failing(runtime: Runtime, service: Bundled, fault: Fault, signal: AbortSignal | undefined): Promise<SetupError> {
  const main = service.target();
  const target: Target = { service: main.service, container: fault.container ?? main.container };
  const logs = await runtime.logs(target, 40, { signal });
  const message = `${failingText(service, fault)} Last log lines:\n${logs}`;
  log.warn("cannot start", { service: dbg(service.name()), reason: fault.reason, pod: dbg(fault.pod) });
  const source = new RuntimeError({ kind: "Failing", service: service.name(), reason: fault.reason, message });
  return new SetupError({ kind: "Runtime", source });
}

/// What is wrong with a pod that cannot start, and what an admin does about it.
export function failingText(service: Bundled, fault: Fault): string {
  const name = service.name();
  const restart = `omzero server runtime restart ${service.id()}`;
  const container = fault.container ?? "";
  const image = fault.image ?? "its image";
  const said = fault.message === "" ? "" : ` (${fault.message})`;
  switch (fault.reason) {
    case "ImagePull":
      return (
        `${name} cannot start: the node cannot download ${image} for its ${container} container${said}. ` +
        `Check the node's internet access and the registry's download limits, then run ${restart}.`
      );
    case "CrashLoop":
      if (fault.stopped === "OOMKilled") {
        const limit = fault.memory === undefined ? "its memory limit" : `its ${quantity(fault.memory)} memory limit`;
        return (
          `${name} keeps stopping: its ${container} container ran out of ${limit} ` +
          `and restarted ${fault.restarts} times. Free memory on the node, then run ${restart}.`
        );
      }
      return (
        `${name} keeps stopping: its ${container} container ${fault.exitCode === undefined ? "stopped" : `exited with code ${fault.exitCode}`} ` +
        `and restarted ${fault.restarts} times. The log lines below say why. Fix that, then run ${restart}.`
      );
    case "ContainerConfig":
      return `${name} cannot start its ${container} container: K3s cannot set it up${said}. Run ${restart} to write its settings again.`;
    case "InvalidImageName":
      return `${name} cannot start: K3s cannot read the image name ${image} of its ${container} container${said}. Install a release that fixes it.`;
    case "Unschedulable":
      return (
        `${name} cannot start: no node takes its pod${said}. ` +
        "When that names a PersistentVolumeClaim, the claim is not bound: check the storage class ([runtime] storage_class). " +
        `When it names memory or CPU, free some on the node. Then run ${restart}.`
      );
  }
}

/// A K3s memory quantity as people write it: `4096Mi` is 4096 MiB.
function quantity(value: string): string {
  const unit = /^(\d+)([KMGT]i)$/.exec(value);
  return unit === null ? value : `${unit[1]} ${unit[2]}B`;
}

type Probed = { ok: true; pod: string } | { ok: false; waiting: string; failing?: Fault | undefined };

function chainOf(error: unknown): string {
  if (error instanceof RuntimeError) return error.chain();
  if (error instanceof SetupError) return error.chain();
  return error instanceof Error ? error.message : String(error);
}

/// One health check: the pod of a finished rollout that answered it, what is still awaited, or why its pod cannot
/// start. `watch` follows the rollout across the checks of one wait.
async function probe(
  http: HttpClient,
  config: Config,
  runtime: Runtime,
  service: Bundled,
  watch: Watch,
  signal: AbortSignal | undefined,
): Promise<Probed> {
  const name = service.target().service;
  let pod: string;
  try {
    const rollout = watch.see(await runtime.rollout(name, { signal }), performance.now());
    if (rollout.kind === "Waiting") return { ok: false, waiting: rollout.reason };
    if (rollout.kind === "Failing") return { ok: false, waiting: `pod ${rollout.pod} cannot start`, failing: rollout };
    pod = rollout.pod;
  } catch (error) {
    return { ok: false, waiting: chainOf(error) };
  }
  const answered = await answers(http, config, service, signal);
  let same = false;
  try {
    const still = await runtime.rollout(name, { signal });
    same = still.kind === "Done" && still.pod === pod;
  } catch {
    same = false;
  }
  if (answered && same) return { ok: true, pod };
  return { ok: false, waiting: `pod ${pod} is ready but its health check did not answer` };
}

/// Whether the service's health URL answers 2xx now: one request, no look at its rollout.
/// For a service the runtime kept as it was, which no rollout replaces.
export async function answers(
  http: HttpClient,
  config: Config,
  service: Bundled,
  signal?: AbortSignal | undefined,
): Promise<boolean> {
  const headers: Record<string, string> = {};
  const host = service.healthHost();
  if (host !== undefined) headers["host"] = host;
  try {
    const response = await http.fetch(service.healthUrl(config), {
      timeoutMs: 5000,
      headers,
      ...(signal === undefined ? {} : { signal }),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}
