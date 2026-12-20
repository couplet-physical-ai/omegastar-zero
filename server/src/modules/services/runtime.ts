//
//! The supervisor.
//! An image runs through the runtime library (`../../lib/runtime`), as the built-in engines do
//! (`engines.serve`): as a K3s Deployment in the server's namespace.
//! A single binary runs as a systemd unit with a dynamic user.
//! All of them restart on their own and start again at boot.
//!
//! Error style: the Rust functions return `Result<T, omz_core::Error>`; here they throw `OmzError`.
//! `healthy` returned `Result<(), String>`: here it answers `undefined` when healthy, else the reason.
//! Durations are milliseconds (`waitHealthy(state, addr, path, limitMs)`).

import { createHash } from "node:crypto";
import { STATUS_CODES } from "node:http";
import { constants } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";

import {
  type AppState,
  DAEMON_HOST,
  type IpAddr,
  logger,
  newId,
  OmzError,
  Secret,
  SocketAddr,
  uuidSimple,
} from "../../core/index.ts";
import {
  Container,
  Health,
  Policy,
  type Rollout,
  Runtime,
  RuntimeError,
  type ServiceSpec,
  type Target,
} from "../../lib/runtime/index.ts";
import { withRootCert } from "./database.ts";
import * as engines from "./engines.ts";
import { MANIFEST_FILE, type Manifest } from "./manifest.ts";

const log = logger("omz_services");

/** `SHORT`: 60 s. */
const SHORT = 60_000;
/** `PULL`: 30 min. */
const PULL = 30 * 60_000;
/** `DOWNLOAD`: 15 min. */
const DOWNLOAD = 15 * 60_000;
/** Where binary modules live on the host. Tests point these at a directory of their own. */
export const HOST_PATHS = {
  /** The executables: readable by the units' dynamic users, unlike the server's data directory. */
  binaries: "/usr/local/lib/omz-services",
  units: "/etc/systemd/system",
  /** Where systemd keeps `StateDirectory=`: `private/<name>` for a dynamic user, with a link `<name>` to it. */
  state: "/var/lib",
};
/** The container's name inside a module's K3s Deployment. */
const K3S_CONTAINER = "module";

// Kind

/** How a module runs: `{ kind: "K3s", image }` or `{ kind: "Systemd", binary }` (`kind` = the Rust variant). */
export type Kind = { kind: "K3s"; image: string } | { kind: "Systemd"; binary: string };

function present(value: string | null | undefined): value is string {
  return value !== undefined && value !== null;
}

/** An image runs on K3s; a binary runs as a systemd unit. */
export function kindOf(manifest: Manifest): Kind | undefined {
  const image = manifest.runtime.image;
  const binary = manifest.runtime.binary;
  if (present(image) && !present(binary)) return { kind: "K3s", image };
  if (!present(image) && present(binary)) return { kind: "Systemd", binary };
  return undefined;
}

/** `k3s` or `systemd`. */
export function kindName(kind: Kind): "k3s" | "systemd" {
  switch (kind.kind) {
    case "K3s":
      return "k3s";
    case "Systemd":
      return "systemd";
  }
}

/** The image of a module that runs through the runtime library. */
export function kindImage(kind: Kind): string | undefined {
  switch (kind.kind) {
    case "K3s":
      return kind.image;
    case "Systemd":
      return undefined;
  }
}

/** Rust's `Kind::K3s { image }`, `Kind::Systemd { binary }`, `Kind::of`, `.name()` and `.image()`. */
export const Kind = {
  K3s: (fields: { image: string }): Kind => ({ kind: "K3s", image: fields.image }),
  Systemd: (fields: { binary: string }): Kind => ({ kind: "Systemd", binary: fields.binary }),
  of: kindOf,
  name: kindName,
  image: kindImage,
} as const;

// addresses

/** Where each module on K3s answers, as its Service said; looked up again after a restart. */
const ADDRESSES = new Map<string, SocketAddr>();

/** The Deployment, Service and Secret name of module `id` on K3s: `omz-svc-<id>`, with `-` for `_`. */
export function k3sName(id: string): string {
  return `omz-svc-${id.replaceAll("_", "-")}`;
}

/** A module that runs from an image: what its spec needs besides its variables. */
export interface ImageModule {
  id: string;
  image: string;
  port: number;
  /** The path that answers 2xx once the module is up. */
  health: string;
}

function imageModuleOf(manifest: Manifest, image: string, port: number): ImageModule {
  return { id: manifest.id, image, port, health: manifest.runtime.health };
}

/**
 * The module's service: one container with every variable in the service's Secret, ready when its health
 * path answers. `daemon` is the daemon's address, which the pod reaches as `DAEMON_HOST`.
 */
export function imageSpec(
  module: ImageModule,
  vars: readonly (readonly [string, string])[],
  daemon: IpAddr | undefined,
): ServiceSpec {
  const container = new Container(K3S_CONTAINER, module.image);
  container.secretEnv = vars.map(([key, value]) => [key, new Secret(value)]);
  container.readiness = { kind: "Http", port: module.port, path: module.health };
  return {
    name: k3sName(module.id),
    hostname: undefined,
    containers: [container],
    ports: [{ name: "http", port: module.port }],
    volumes: [],
    hostAliases: daemon === undefined ? [] : [{ ip: daemon, hostnames: [DAEMON_HOST] }],
  };
}

/** The service without its variables: enough to stop it, remove it, read its logs or find its address. */
function shape(manifest: Manifest, image: string, port: number): ServiceSpec {
  return imageSpec(imageModuleOf(manifest, image, port), [], undefined);
}

function specError(error: RuntimeError): OmzError {
  return OmzError.domain(
    502,
    "service_runtime_failed",
    error.chain(),
    "Check that k3s kubectl reaches the namespace in [runtime], then retry.",
  );
}

/** Awaits a runtime-library call, turning its `RuntimeError` into `specError` (Rust's `map_err(spec_error)`). */
async function onRuntime<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof RuntimeError) throw specError(error);
    throw error;
  }
}

/** Where the server reaches the module: the address of its K3s Service, or `127.0.0.1:<port>` for a unit. */
export async function address(state: AppState, manifest: Manifest, port: number): Promise<SocketAddr> {
  const kind = kindOf(manifest);
  if (kind?.kind !== "K3s") return SocketAddr.of("127.0.0.1", port);
  return remembered(manifest.id) ?? (await lookUp(state, shape(manifest, kind.image, port), manifest.id));
}

/** Asks the runtime where the module's `http` port answers and remembers it. */
async function lookUp(state: AppState, spec: ServiceSpec, id: string): Promise<SocketAddr> {
  const runtime = Runtime.fromConfig(state.config());
  const addr = await onRuntime(engines.address(runtime, spec));
  remember(id, addr);
  return addr;
}

export function remembered(id: string): SocketAddr | undefined {
  return ADDRESSES.get(id);
}

export function remember(id: string, addr: SocketAddr): void {
  ADDRESSES.set(id, addr);
}

export function forget(id: string): void {
  ADDRESSES.delete(id);
}

// files

/** Whether `deploy` fetches the image or binary again when one is already there. */
export const Fetch = {
  IfMissing: "IfMissing",
  Always: "Always",
} as const;
export type Fetch = (typeof Fetch)[keyof typeof Fetch];

export function unit(id: string): string {
  return `omz-svc-${id}.service`;
}

/** Rust's `Path::join`: an absolute part replaces the path, any other is appended after one `/`. */
function join(base: string, ...parts: string[]): string {
  let path = base;
  for (const part of parts) {
    if (part.startsWith("/")) path = part;
    else if (path === "" || path.endsWith("/")) path = `${path}${part}`;
    else path = `${path}/${part}`;
  }
  return path;
}

/** Rust's `Path::parent` for the absolute paths this file builds. */
function parent(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, "");
  const at = trimmed.lastIndexOf("/");
  if (at < 0) return trimmed === "" ? undefined : "";
  if (at === 0) return trimmed.length > 1 ? "/" : undefined;
  return trimmed.slice(0, at).replace(/\/+$/, "") || "/";
}

/** Rust's `Path::with_extension`: the file name's extension (after its last `.`, not a leading one) replaced. */
function withExtension(path: string, extension: string): string {
  const at = path.lastIndexOf("/");
  const dir = path.slice(0, at + 1);
  const name = path.slice(at + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${dir}${stem}.${extension}`;
}

/** `data_dir/services/<id>/env`. */
export function envPath(dataDir: string, id: string): string {
  return join(dataDir, "services", id, "env");
}

function binaryPath(id: string): string {
  return join(HOST_PATHS.binaries, id, id);
}

/**
 * Where a unit finds the database's root certificate: beside its binary, where its dynamic user may read.
 * That user cannot enter the server's data directory (mode 0700).
 */
export function caPath(id: string): string {
  return join(HOST_PATHS.binaries, id, "database-ca.pem");
}

/**
 * The variables of a unit whose database has a root certificate, which the env file cannot hold as `DATABASE_CA`:
 * `sslrootcert` in `DATABASE_URL` names `file`, and `DATABASE_CA_FILE` does too.
 * A secret of the module with that name comes later in the file, and systemd keeps the last one.
 */
export function unitVars(vars: readonly (readonly [string, string])[], file: string): [string, string][] {
  return vars.flatMap(([key, value]): [string, string][] => {
    if (key === "DATABASE_URL") return [[key, withRootCert(value, file)]];
    if (key === "DATABASE_CA") return [[key, value], ["DATABASE_CA_FILE", file]];
    return [[key, value]];
  });
}

/**
 * `KEY=value` lines, as systemd's `EnvironmentFile=` reads them.
 * Values with a line break are left out, since the format cannot hold one.
 */
export function envText(vars: readonly (readonly [string, string])[]): string {
  return vars
    .filter(([, value]) => !value.includes("\n") && !value.includes("\r"))
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
}

export function unitText(id: string, name: string, env: string): string {
  const binary = binaryPath(id);
  return (
    "[Unit]\n" +
    `Description=Omegastar Zero service module ${name} (${id})\n` +
    "After=network-online.target omegastar-zero.service\n" +
    "Wants=network-online.target\n" +
    "\n" +
    "[Service]\n" +
    `EnvironmentFile=${env}\n` +
    `Environment=HOME=/var/lib/omz-svc-${id}\n` +
    `ExecStart=${binary}\n` +
    "DynamicUser=yes\n" +
    `StateDirectory=omz-svc-${id}\n` +
    `WorkingDirectory=/var/lib/omz-svc-${id}\n` +
    "Restart=always\n" +
    "RestartSec=2\n" +
    "\n" +
    "[Install]\n" +
    "WantedBy=multi-user.target\n"
  );
}

/** The last lines of a command's output, which may name what went wrong. */
export function tail(bytes: Uint8Array): string {
  // Rust applies `String::from_utf8_lossy`, `str::trim`, then `str::lines`.
  // JS `trim` keeps U+0085 but strips U+FEFF, the opposite of Rust.
  // Trimmed text never ends in a line break, so `split` has no empty final line to drop.
  const text = new TextDecoder().decode(bytes).trim();
  const lines = text === "" ? [] : text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - 10)).join("\n");
}

/**
 * The message of a failed process, file or HTTP operation: the library's own text (node's, Bun's or core's
 * `HttpClient`'s), where Rust printed `io::Error`'s or `reqwest::Error`'s.
 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `StatusCode`'s Display: `404 Not Found`, with the reason phrase of `node:http`. */
function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

// commands

export function runtimeError(message: string): OmzError {
  return OmzError.domain(
    502,
    "service_runtime_failed",
    message,
    "Check that K3s (images) or systemd (binaries) works on the server, then retry.",
  );
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const all = new Uint8Array(a.length + b.length);
  all.set(a, 0);
  all.set(b, a.length);
  return all;
}

/**
 * Runs `program args`. It returns stdout or fails with the last output lines.
 * `signal` represents the caller's future being dropped when a request's client disconnects.
 * On abort, the child is killed (`kill_on_drop(true)`) and the promise rejects with `signal.reason`.
 */
async function command(
  program: string,
  args: readonly string[],
  limitMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const label = `${program} ${args[0] ?? ""}`;
  // A future dropped before its first poll never starts the child.
  if (signal?.aborted === true) throw signal.reason;
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    // `env: process.env`: the child inherits the current environment (PATH included) as tokio's `Command` does;
    // Bun would otherwise look the program up in the environment the process started with.
    child = Bun.spawn([program, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: process.env });
  } catch (error) {
    throw runtimeError(`cannot run ${label}: ${errorText(error)}`);
  }
  const run = Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).bytes(),
    child.exited,
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"elapsed">((resolve) => {
    timer = setTimeout(() => resolve("elapsed"), limitMs);
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal === undefined) return;
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const out = await Promise.race([run, expired, aborted]).finally(() => {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  });
  if (out === "elapsed" || out === "aborted") {
    // `kill_on_drop(true)`: the dropped future kills the child.
    child.kill("SIGKILL");
    void run.catch(() => undefined);
    if (out === "aborted") throw (signal as AbortSignal).reason;
    throw runtimeError(`${label}: deadline has elapsed after ${Math.floor(limitMs / 1000)}s`);
  }
  const [stdout, stderr, code] = out;
  if (code === 0 && child.signalCode === null) return new TextDecoder().decode(stdout).trim();
  throw runtimeError(`${label} failed: ${tail(concat(stderr, stdout))}`);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function writePrivate(path: string, text: string): Promise<void> {
  const dir = parent(path);
  if (dir !== undefined) {
    await mkdir(dir, { recursive: true }).catch((e: unknown) => {
      throw runtimeError(`cannot create ${dir}: ${errorText(e)}`);
    });
  }
  await writeFile(path, text).catch((e: unknown) => {
    throw runtimeError(`cannot write ${path}: ${errorText(e)}`);
  });
  await chmod(path, 0o600).catch((e: unknown) => {
    throw runtimeError(`cannot protect ${path}: ${errorText(e)}`);
  });
}

/**
 * Writes the database's root certificate where unit `id` reads it, and replaces the file at once.
 * Everyone may read it, as a root certificate is public. Without one, a file left from before is deleted.
 */
async function writeCa(id: string, ca: string | undefined): Promise<void> {
  const path = caPath(id);
  if (ca === undefined) {
    await rm(path, { force: true }).catch((e: unknown) => {
      throw runtimeError(`cannot delete ${path}: ${errorText(e)}`);
    });
    return;
  }
  const dir = parent(path) ?? HOST_PATHS.binaries;
  await mkdir(dir, { recursive: true }).catch((e: unknown) => {
    throw runtimeError(`cannot create ${dir}: ${errorText(e)}`);
  });
  const partial = withExtension(path, "partial");
  await writeFile(partial, ca).catch((e: unknown) => {
    throw runtimeError(`cannot write ${partial}: ${errorText(e)}`);
  });
  await chmod(partial, 0o644).catch((e: unknown) => {
    throw runtimeError(`cannot share ${partial}: ${errorText(e)}`);
  });
  await rename(partial, path).catch((e: unknown) => {
    throw runtimeError(`cannot move ${path} in place: ${errorText(e)}`);
  });
}

// lifecycle

/** Fetches the image or binary and (re)starts the service with `vars`. */
export async function deploy(
  state: AppState,
  manifest: Manifest,
  port: number,
  vars: readonly (readonly [string, string])[],
  fetch: Fetch,
): Promise<void> {
  const kind = kindOf(manifest);
  if (kind === undefined) throw runtimeError("the manifest names no runtime");
  switch (kind.kind) {
    case "K3s":
      await runImage(state, imageModuleOf(manifest, kind.image, port), vars, fetch);
      break;
    case "Systemd": {
      const id = manifest.id;
      const env = envPath(state.config().dataDir, id);
      const ca = vars.find(([key]) => key === "DATABASE_CA")?.[1];
      await writePrivate(env, envText(ca === undefined ? vars : unitVars(vars, caPath(id))));
      await installBinary(state, id, kind.binary, manifest.runtime.sha256 ?? undefined);
      await writeCa(id, ca);
      await runUnit(id, manifest.name, env);
      break;
    }
  }
  log.info("service deployed", { module: manifest.id });
}

/**
 * When `deploy` replaces a module that runs: on a change of its variables or image, or on every update,
 * which starts it from the image again.
 */
export function policy(fetch: Fetch): Policy {
  switch (fetch) {
    case "IfMissing":
      return Policy.IfChanged;
    case "Always":
      return Policy.Always;
  }
}

/** Runs the module's service through the runtime library, then records where it answers. */
async function runImage(
  state: AppState,
  module: ImageModule,
  vars: readonly (readonly [string, string])[],
  fetch: Fetch,
): Promise<void> {
  const daemon = state.config().runtime.daemonAddress;
  if (daemon === undefined) {
    throw OmzError.domain(
      503,
      "no_daemon_address",
      "a module on K3s reaches the server at the daemon's address, which is not known",
      "Set [runtime] daemon_address in server.toml to an address the pods reach, then restart.",
    );
  }
  const spec = imageSpec(module, vars, daemon);
  const runtime = Runtime.fromConfig(state.config());
  await onRuntime(runtime.ensureImage(module.image));
  forget(module.id);
  const addr = await onRuntime(engines.serve(runtime, spec, policy(fetch)));
  remember(module.id, addr);
}

async function runUnit(id: string, name: string, env: string): Promise<void> {
  const unitPath = join(HOST_PATHS.units, unit(id));
  await writePrivate(unitPath, unitText(id, name, env));
  await command("systemctl", ["daemon-reload"], SHORT);
  await command("systemctl", ["enable", unit(id)], SHORT);
  await command("systemctl", ["restart", unit(id)], SHORT);
}

/**
 * Returns the bytes from a GET of `source`, with a `DOWNLOAD` timeout. It refuses 4xx or 5xx answers and reads
 * the whole body.
 * On failure, it reports `service_runtime_failed`: `cannot download <source>: ` followed by the client's message
 * or `HTTP <status>`.
 */
export async function download(state: AppState, source: string): Promise<Uint8Array> {
  let response: Response;
  try {
    // The client aborts the request and body read once `DOWNLOAD` has passed.
    response = await state.http().fetch(source, { timeoutMs: DOWNLOAD });
  } catch (error) {
    throw runtimeError(`cannot download ${source}: ${errorText(error)}`);
  }
  if (response.status >= 400 && response.status < 600) {
    void response.body?.cancel().catch(() => undefined);
    throw runtimeError(`cannot download ${source}: HTTP ${statusText(response.status)}`);
  }
  try {
    return await response.bytes();
  } catch (error) {
    throw runtimeError(`cannot download ${source}: ${errorText(error)}`);
  }
}

/** ASCII-only lower case, as `eq_ignore_ascii_case` compares. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Whether a file's mode lets everyone read it and has an execute bit. */
function shareable(mode: number): boolean {
  return (mode & 0o004) !== 0 && (mode & 0o111) !== 0;
}

/**
 * The bytes of the binary `source` names.
 * They are downloaded from an `http(s)` URL, or read from a path (or `file://`) on the server.
 *
 * KEEP (security): the server reads the path as root and installs a copy that everyone may read.
 * So a path must name a regular file, not a link, that everyone may already read and that has an execute bit.
 * Anything else is refused with a field error, so an admin cannot copy a file only root may read.
 * The file is opened without following a link and checked through that handle.
 * So it cannot be swapped between the check and the read.
 */
export async function readBinary(state: AppState, source: string): Promise<Uint8Array> {
  if (source.startsWith("https://") || source.startsWith("http://")) {
    return download(state, source);
  }
  const path = source.startsWith("file://") ? source.slice("file://".length) : source;
  let file: FileHandle;
  try {
    // O_NONBLOCK: a FIFO named here must not hold the open until something writes to it.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // ELOOP: the path names a link, which O_NOFOLLOW refuses to open.
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw notAnExecutable(path);
    throw runtimeError(`cannot read ${path}: ${errorText(error)}`);
  }
  try {
    const found = await file.stat();
    if (!found.isFile() || !shareable(found.mode)) throw notAnExecutable(path);
    return new Uint8Array(await file.readFile());
  } catch (error) {
    if (error instanceof OmzError) throw error;
    throw runtimeError(`cannot read ${path}: ${errorText(error)}`);
  } finally {
    await file.close();
  }
}

function notAnExecutable(path: string): OmzError {
  return OmzError.field(
    "invalid_binary",
    "runtime.binary",
    `${path} is not a regular file that everyone may read and run. Name a file, not a link, with mode 755 ` +
      "(chmod 755 <file>), or an https:// URL of the binary.",
  );
}

async function installBinary(
  state: AppState,
  id: string,
  source: string,
  sha256: string | undefined,
): Promise<void> {
  const bytes = await readBinary(state, source);
  if (sha256 !== undefined) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (asciiLower(actual) !== asciiLower(sha256)) {
      throw runtimeError(`the binary's SHA-256 is ${actual}, not ${sha256}`);
    }
  }
  const target = binaryPath(id);
  const dir = parent(target) ?? HOST_PATHS.binaries;
  await mkdir(dir, { recursive: true }).catch((e: unknown) => {
    throw runtimeError(`cannot create ${dir}: ${errorText(e)}`);
  });
  const partial = withExtension(target, "partial");
  await writeFile(partial, bytes).catch((e: unknown) => {
    throw runtimeError(`cannot write ${partial}: ${errorText(e)}`);
  });
  await chmod(partial, 0o755).catch((e: unknown) => {
    throw runtimeError(`cannot mark ${partial} executable: ${errorText(e)}`);
  });
  await rename(partial, target).catch((e: unknown) => {
    throw runtimeError(`cannot move ${target} in place: ${errorText(e)}`);
  });
}

/**
 * Starts a stopped unit again.
 * A module from an image starts through `deploy` instead, which has its variables.
 */
export async function start(manifest: Manifest): Promise<void> {
  if (kindOf(manifest)?.kind === "Systemd") {
    await command("systemctl", ["enable", "--now", unit(manifest.id)], SHORT);
  }
}

/**
 * Stops the service; it stays stopped across reboots until it is started again.
 * On K3s its Deployment is scaled to zero.
 * A module whose install failed early may have no unit or Deployment yet: then there is nothing to stop.
 */
export async function stop(state: AppState, manifest: Manifest, port: number): Promise<void> {
  const kind = kindOf(manifest);
  if (kind === undefined) return;
  switch (kind.kind) {
    case "K3s": {
      const runtime = Runtime.fromConfig(state.config());
      const spec = shape(manifest, kind.image, port);
      try {
        await runtime.stop(spec);
      } catch (error) {
        // Scaling fails when the Deployment is not there; only then is the failure nothing to report.
        if (!(error instanceof RuntimeError) || (await onRuntime(runtime.health(spec))) !== Health.Missing) {
          throw error instanceof RuntimeError ? specError(error) : error;
        }
      }
      return;
    }
    case "Systemd":
      if (await exists(join(HOST_PATHS.units, unit(manifest.id)))) {
        await command("systemctl", ["disable", "--now", unit(manifest.id)], SHORT);
      }
      return;
  }
}

/**
 * Stops the service and deletes its K3s Deployment, Service and Secret, or its unit, binary (with the database's
 * root certificate beside it) and environment file.
 * With `purge` a unit's state directory goes too, so a module installed again starts without its old files.
 */
export async function remove(
  state: AppState,
  manifest: Manifest,
  port: number,
  options: { purge?: boolean } = {},
): Promise<void> {
  const id = manifest.id;
  const kind = kindOf(manifest);
  if (kind?.kind === "K3s") {
    await removeService(state, shape(manifest, kind.image, port), id);
  } else if (kind?.kind === "Systemd") {
    await removeUnit(id, options.purge === true);
  }
  await removeEnvironment(state, id);
  if (kind?.kind === "Systemd" && options.purge === true) await removeState(id);
}

/**
 * Deletes what module `id` left on this server after a removal without purge, whichever of it is there: its K3s
 * service, unit, binary, environment file and state directory. The manifest is gone, so both runtimes are looked
 * at; one that cannot be asked, such as a K3s this server does not have, holds nothing. A piece that cannot be
 * deleted is logged and the rest goes on, as in the purge of an installed module. Answers whether any was there.
 */
export async function purgeLeftovers(state: AppState, id: string): Promise<boolean> {
  const spec = named(id);
  const files = [join(HOST_PATHS.units, unit(id)), join(HOST_PATHS.binaries, id), ...statePaths(id)];
  const env = environmentDir(state, id);
  if (env !== undefined) files.push(env);
  const onHost = await Promise.all(files.map(onDisk));
  const inK3s = await deployed(state, spec);
  if (!inK3s && !onHost.some(Boolean)) return false;
  const steps = [
    async (): Promise<void> => {
      if (inK3s) await removeService(state, spec, id);
    },
    () => removeUnit(id, true),
    () => removeEnvironment(state, id),
    () => removeState(id),
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      log.warn("part of the removed module could not be purged", { module: id, error: errorText(error) });
    }
  }
  return true;
}

/** Module `id`'s K3s service as far as finding or deleting it goes, which both go by its name alone. */
function named(id: string): ServiceSpec {
  return { name: k3sName(id), hostname: undefined, containers: [], ports: [], volumes: [], hostAliases: [] };
}

/** Whether K3s has the Deployment of `spec`. A runtime that cannot be asked has none. */
async function deployed(state: AppState, spec: ServiceSpec): Promise<boolean> {
  try {
    return (await Runtime.fromConfig(state.config()).health(spec)) !== Health.Missing;
  } catch (error) {
    log.info("K3s cannot be asked for a removed module", { service: spec.name, error: errorText(error) });
    return false;
  }
}

/** Whether `path` is there, a link included even when what it names is gone. */
async function onDisk(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/** Deletes the K3s Deployment, Service and Secret of `spec`, which runs module `id`. */
async function removeService(state: AppState, spec: ServiceSpec, id: string): Promise<void> {
  await onRuntime(Runtime.fromConfig(state.config()).remove(spec));
  forget(id);
}

/**
 * Stops and deletes the unit of module `id` and its binary, whichever are there.
 * With `purge` systemd cleans the unit's state directory first.
 */
async function removeUnit(id: string, purge: boolean): Promise<void> {
  const unitPath = join(HOST_PATHS.units, unit(id));
  if (await exists(unitPath)) {
    await command("systemctl", ["disable", "--now", unit(id)], SHORT);
    // systemd cleans a unit's state only while it still knows the unit.
    if (purge) await cleanState(id);
    await unlink(unitPath).catch((e: unknown) => {
      throw runtimeError(`cannot delete ${unitPath}: ${errorText(e)}`);
    });
    await command("systemctl", ["daemon-reload"], SHORT);
  }
  const dir = join(HOST_PATHS.binaries, id);
  if (await exists(dir)) {
    await rm(dir, { recursive: true }).catch((e: unknown) => {
      throw runtimeError(`cannot delete ${dir}: ${errorText(e)}`);
    });
  }
}

/** `data_dir/services/<id>`, the directory of the module's environment file. */
function environmentDir(state: AppState, id: string): string | undefined {
  return parent(envPath(state.config().dataDir, id));
}

/** Deletes the directory of module `id`'s environment file when it is there. */
async function removeEnvironment(state: AppState, id: string): Promise<void> {
  const dir = environmentDir(state, id);
  if (dir !== undefined && (await exists(dir))) {
    await rm(dir, { recursive: true }).catch((e: unknown) => {
      throw runtimeError(`cannot delete ${dir}: ${errorText(e)}`);
    });
  }
}

/**
 * `systemctl clean --what=state`: deletes the state directory of a stopped unit.
 * A failure is left to [`removeState`].
 */
async function cleanState(id: string): Promise<void> {
  try {
    await command("systemctl", ["clean", "--what=state", unit(id)], SHORT);
  } catch (error) {
    const reason = errorText(error);
    log.info("systemctl clean failed; the state directory is deleted by hand", { module: id, error: reason });
  }
}

/** The state directory of module `id`'s unit and the link systemd makes to it ([`removeState`]). */
function statePaths(id: string): string[] {
  const name = `omz-svc-${id}`;
  return [join(HOST_PATHS.state, "private", name), join(HOST_PATHS.state, name)];
}

/**
 * Deletes what is left of a unit's state directory.
 * A dynamic user's state lives in `private/omz-svc-<id>` under [`HOST_PATHS`]`.state`.
 * systemd links `omz-svc-<id>` there to it. Nothing there is nothing to do.
 */
async function removeState(id: string): Promise<void> {
  for (const path of statePaths(id)) {
    // `rm` takes a link away without following it.
    await rm(path, { recursive: true, force: true }).catch((e: unknown) => {
      throw runtimeError(`cannot delete ${path}: ${errorText(e)}`);
    });
  }
}

/**
 * The last `lines` lines the service wrote.
 *
 * `opts.signal` is optional and comes from the request. `services.logs` awaited this inside the handler.
 * If the client went away, the future was dropped and `kill_on_drop` killed `journalctl`.
 * On abort, the child is killed and the promise rejects with the signal's reason.
 * On K3s, the signal goes to the runtime library's `logs`.
 */
export async function logs(
  state: AppState,
  manifest: Manifest,
  lines: number,
  opts?: { signal?: AbortSignal },
): Promise<string> {
  const id = manifest.id;
  const signal = opts?.signal;
  const kind = kindOf(manifest);
  if (kind === undefined) return "";
  switch (kind.kind) {
    case "K3s": {
      const target: Target = { service: k3sName(id), container: K3S_CONTAINER };
      return Runtime.fromConfig(state.config()).logs(target, lines, { signal });
    }
    case "Systemd":
      return command(
        "journalctl",
        ["-u", unit(id), "-n", String(lines), "--no-pager", "-o", "cat"],
        SHORT,
        signal,
      );
  }
}

/**
 * `/omz-module.json` from inside `image` on a K3s node: the node pulls the image, `k3s ctr` mounts it
 * read-only and unmounts it again.
 */
export async function imageManifest(state: AppState, image: string): Promise<Uint8Array> {
  const config = state.config();
  await onRuntime(Runtime.fromConfig(config).ensureImage(image));
  const program = config.runtime.k3s ?? "k3s";
  const dir = join(config.dataDir, "services", ".manifests", `omz-manifest-${uuidSimple(newId())}`);
  await mkdir(dir, { recursive: true }).catch((e: unknown) => {
    throw runtimeError(`cannot create ${dir}: ${errorText(e)}`);
  });
  const read = await settle(readMounted(program, image, dir));
  const unmounted = await settle(command(program, ctrUnmount(dir), SHORT));
  try {
    await rmdir(dir);
  } catch (error) {
    log.warn("cannot delete the manifest mount point", { error: errorText(error), dir });
  }
  if (!read.ok) throw read.error;
  if (!unmounted.ok) throw unmounted.error;
  return read.value;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(work: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    return { ok: false, error };
  }
}

async function readMounted(program: string, image: string, dir: string): Promise<Uint8Array> {
  await command(program, ctrMount(image, dir), PULL);
  const file = join(dir, MANIFEST_FILE);
  return readFile(file).catch((e: unknown) => {
    throw runtimeError(`the image has no /${MANIFEST_FILE}: ${errorText(e)}`);
  });
}

/** `k3s ctr` in the namespace where K3s keeps its images, mounting `image` read-only at `target`. */
export function ctrMount(image: string, target: string): string[] {
  return ["ctr", "--namespace", "k8s.io", "images", "mount", image, target];
}

/** Unmounts `target` and removes the snapshot `ctrMount` made. */
export function ctrUnmount(target: string): string[] {
  return ["ctr", "--namespace", "k8s.io", "images", "unmount", "--rm", target];
}

// health

/** Reads where the rollout of a Deployment stands (the runtime's `rollout`; tests pass their own). */
export type ReadRollout = (name: string) => Promise<Rollout>;

/**
 * Waits until the rollout of a module on K3s is done: the new pod alone is left, it is ready, and the Service
 * sends to it alone. Until then a health check through the Service may reach the pod being replaced.
 * A module run as a unit has nothing to wait for.
 */
export async function waitRolledOut(
  state: AppState,
  manifest: Manifest,
  limitMs: number,
  read: ReadRollout = (name) => Runtime.fromConfig(state.config()).rollout(name),
): Promise<void> {
  if (kindOf(manifest)?.kind !== "K3s") return;
  const name = k3sName(manifest.id);
  const started = performance.now();
  for (;;) {
    let reason: string;
    try {
      const now = await read(name);
      if (now.kind === "Done") return;
      reason = now.reason;
    } catch (error) {
      reason = errorText(error);
    }
    if (performance.now() - started >= limitMs) {
      throw OmzError.domain(
        504,
        "service_unhealthy",
        `the new pod of ${manifest.id} did not take over within ${Math.floor(limitMs / 1000)}s: ${reason}`,
        "Read its logs with services.logs; a pod that ignores SIGTERM holds its old copy for 30 s.",
      );
    }
    await Bun.sleep(500);
  }
}

/** Polls `http://<addr><path>` until it answers 2xx, for at most `limitMs`. */
export async function waitHealthy(
  state: AppState,
  addr: SocketAddr,
  path: string,
  limitMs: number,
): Promise<void> {
  const url = `http://${addr.toString()}${path}`;
  const started = performance.now();
  for (;;) {
    const last = await healthy(state, url);
    if (last === undefined) return;
    if (performance.now() - started >= limitMs) {
      throw OmzError.domain(
        504,
        "service_unhealthy",
        `the service did not answer ${path} with 2xx within ${Math.floor(limitMs / 1000)}s: ${last}`,
        "Read its logs with services.logs; it must listen on $HOST:$PORT.",
      );
    }
    await Bun.sleep(500);
  }
}

/** `undefined` when `url` answers 2xx within five seconds, else why not (Rust: `Result<(), String>`). */
export async function healthy(state: AppState, url: string): Promise<string | undefined> {
  let response: Response;
  try {
    // The client aborts the request once five seconds have passed.
    response = await state.http().fetch(url, { timeoutMs: 5000 });
  } catch (error) {
    return errorText(error);
  }
  // The body is never read: drop it so the connection is released.
  void response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return undefined;
  return `HTTP ${statusText(response.status)}`;
}
