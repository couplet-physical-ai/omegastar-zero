// `omzero install`: puts the server on this Ubuntu machine and follows the setup progress.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Config } from "../core/index.ts";
import { CURRENT, job, layout, systemd, unpack } from "../lib/update/index.ts";
import { client as setupClient, pairing, serverfile, tls as setupTls } from "../modules/setup/index.ts";
import { chain, context, withContext, withContextAsync } from "./errors.ts";

type PairingCode = pairing.PairingCode;
const { fetchState, health, pinnedClient } = setupClient;
const { fingerprint } = setupTls;

type Layout = layout.Layout;

const BIN = "/usr/local/bin/omzero";
/** The full-screen progress view; the release archive has it next to `omzero`. */
const TUI = "/usr/local/bin/omzero-tui";
const TUI_NAME = "omzero-tui";
const ETC = "/etc/omegastar-zero";
const UNIT_FILE = "/etc/systemd/system/omegastar-zero.service";
const UNIT = "omegastar-zero.service";
/** How long a fresh install waits for the pairing code, in milliseconds: the first start may install K3s and download images. */
export const FIRST_START = 15 * 60 * 1000;
/** How often the wait for the pairing code says it is still waiting, in milliseconds. */
const PROGRESS_EVERY = 30 * 1000;
/** Where the server finds the web app: a link to `web/` of the current release. */
const WEB = "/usr/local/share/omegastar-zero/web";
/** The web app's directory in the release archive, next to the binary. */
const WEB_NAME = "web";

/** `omzero install` (clap `Args`). */
export interface Args {
  /** Public IP address clients reach this server at; skips looking it up */
  publicIp?: string;
  /** HTTPS port of the server [default: 7443] */
  port?: number;
  /** Install without asking for confirmation */
  yes: boolean;
  /** Run in watch-only mode for this machine's server. */
  watch: boolean;
  /** Print progress as plain lines instead of the full-screen view */
  plain: boolean;
  /** The K3s credentials file [default: /etc/rancher/k3s/k3s.yaml] */
  k3sConfig?: string;
  /** The K3s namespace of the services [default: omz] */
  namespace?: string;
}

/** The daemon's environment file: the public IP and the K3s settings given. */
export function envFile(args: Args): string | undefined {
  const entries: string[] = [];
  if (args.publicIp !== undefined) entries.push(`OMZ_PUBLIC_IP=${displayIp(args.publicIp)}`);
  if (args.k3sConfig !== undefined) entries.push(`OMZ_K3S_CONFIG=${args.k3sConfig}`);
  if (args.namespace !== undefined) entries.push(`OMZ_NAMESPACE=${args.namespace}`);
  return entries.length > 0 ? `${entries.join("\n")}\n` : undefined;
}

/** Rust `IpAddr` Display: IPv4 as given, IPv6 in its canonical form (`::ffff:a.b.c.d` for mapped IPv4). */
export function displayIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  let host: string;
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped?.[1] !== undefined && mapped[2] !== undefined) {
    const hi = Number.parseInt(mapped[1], 16);
    const lo = Number.parseInt(mapped[2], 16);
    return `::ffff:${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return host;
}

/** How progress is shown: `Screen` is the full-screen `omzero-tui` when this is a terminal and it is installed, else plain lines. */
export type View = "Screen" | "Plain";

export async function run(args: Args): Promise<void> {
  requireRoot();
  const configPath = path.join(ETC, "server.toml");
  const upgrade = !args.watch && (await setUpBefore(configPath));
  if (!args.watch) {
    checkPlatform(readToString("/etc/os-release") ?? "", ARCH);
    confirm(args);
    await install(args, configPath);
  }
  const config: Config = await withContextAsync("reading the server config", async () =>
    Config.load(configPath),
  );
  if (upgrade) {
    println(UPGRADED);
    return;
  }
  const view: View = args.plain ? "Plain" : "Screen";
  await follow(config, view);
}

/** What an upgrade ends with: the server was set up before, so there is no pairing code to wait for. */
export const UPGRADED =
  "The server was set up before and now runs the new version. It brings its services up to date " +
  "in the background, which can take a while the first time: follow it with `sudo omzero status` and " +
  "`sudo omzero server runtime show`.";

/** Whether the server at `configPath` was set up before: setup saved its database there. */
export async function setUpBefore(configPath: string): Promise<boolean> {
  try {
    const config: Config = await Config.loadWith(configPath, () => undefined);
    return config.databaseUrl !== undefined && config.databaseUrl !== null;
  } catch {
    return false;
  }
}

export function requireRoot(): void {
  let uid: number;
  try {
    uid = fs.statSync("/proc/self").uid;
  } catch {
    uid = 0xffff_ffff;
  }
  if (uid !== 0) {
    throw new Error("the installer needs root: run it again with sudo");
  }
}

/** Rust `std::env::consts::ARCH`. */
const ARCH: string =
  (
    {
      x64: "x86_64",
      arm64: "aarch64",
      ia32: "x86",
      arm: "arm",
      ppc64: "powerpc64",
      riscv64: "riscv64",
      s390x: "s390x",
      loong64: "loongarch64",
      mips: "mips",
    } as Record<string, string>
  )[process.arch] ?? process.arch;

/** Rust `str::lines`: split on `\n`, drop one trailing `\r` per line, no empty last line. */
function lines(text: string): string[] {
  if (text === "") return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** Accepts Ubuntu 24.04 on `x86_64` only, which the bundled chat server needs. */
export function checkPlatform(osRelease: string, arch: string): void {
  const field = (key: string): string => {
    for (const line of lines(osRelease)) {
      if (line.startsWith(key) && line.slice(key.length).startsWith("=")) {
        return line.slice(key.length + 1).replace(/^"+|"+$/g, "");
      }
    }
    return "";
  };
  if (field("ID") === "ubuntu" && field("VERSION_ID") === "24.04" && arch === "x86_64") {
    return;
  }
  const pretty = field("PRETTY_NAME");
  const name = pretty !== "" ? pretty : "an unknown system";
  throw new Error(
    `omzero install supports Ubuntu 24.04 on x86_64 only; this machine runs ${name} on ${arch}. ` +
      "Create an Ubuntu 24.04 x86_64 server and run the installer there.",
  );
}

function confirm(args: Args): void {
  if (args.yes) return;
  if (process.stdin.isTTY !== true) {
    throw new Error("pass --yes to install without a prompt");
  }
  print(
    "This installs K3s when it is missing and the omegastar-zero service on this machine, and starts them. Continue? [y/N] ",
  );
  const answer = readLine();
  if (["y", "Y", "yes"].includes(answer.trim())) return;
  throw new Error("cancelled");
}

/** Rust `BufRead::read_line` on stdin: up to and including the first newline, or what is there at the end. */
function readLine(): string {
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (;;) {
    let read: number;
    try {
      read = fs.readSync(0, one, 0, 1, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      if ((error as NodeJS.ErrnoException).code === "EINTR") continue;
      throw error;
    }
    if (read === 0) break;
    const byte = one[0] ?? 0;
    bytes.push(byte);
    if (byte === 0x0a) break;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

/** How a child process ended (Rust `std::process::ExitStatus`). */
export interface ExitStatus {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export function success(status: ExitStatus): boolean {
  return status.code === 0;
}

/** Rust `ExitStatus` Display on Unix: `exit status: N` or `signal: N (SIGNAME)`. */
export function displayStatus(status: ExitStatus): string {
  if (status.code !== null) return `exit status: ${status.code}`;
  if (status.signal !== null) {
    const number = (os.constants.signals as Record<string, number>)[status.signal];
    return number === undefined ? `signal: ${status.signal}` : `signal: ${number} (${status.signal})`;
  }
  return "exit status: unknown";
}

/** What a finished child printed (Rust `std::process::Output`). */
export interface Output {
  status: ExitStatus;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

const ENV = (): NodeJS.ProcessEnv => ({ ...process.env, DEBIAN_FRONTEND: "noninteractive" });

/** Runs `program` with a time limit, failing on a non-zero exit. */
function sh(program: string, args: readonly string[], seconds: number): void {
  const result = spawnSync("timeout", ["--kill-after=10", String(seconds), program, ...args], {
    env: ENV(),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.error !== undefined) {
    throw context(`running ${program}`, result.error);
  }
  const status: ExitStatus = { code: result.status, signal: result.signal };
  if (success(status)) return;
  throw new Error(`\`${program} ${args.join(" ")}\` failed (${displayStatus(status)})`);
}

/**
 * Runs `program` like `sh` but keeps its output to itself: answers its standard output on success, and puts
 * what it printed in the error when it fails.
 */
function shQuiet(program: string, args: readonly string[], seconds: number): string {
  const result = spawnSync("timeout", ["--kill-after=10", String(seconds), program, ...args], {
    env: ENV(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (result.error !== undefined) {
    throw context(`running ${program}`, result.error);
  }
  return quietResult(program, {
    status: { code: result.status, signal: result.signal },
    stdout: result.stdout,
    stderr: result.stderr,
  });
}

/** Rust `String::from_utf8_lossy`. */
function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

export function quietResult(program: string, out: Output): string {
  const stdout = lossy(out.stdout);
  if (success(out.status)) return stdout;
  const stderr = lossy(out.stderr);
  const printed = [stdout.trim(), stderr.trim()].filter((text) => text !== "").join("\n");
  throw new Error(`\`${program}\` failed (${displayStatus(out.status)}): ${printed}`);
}

function hasK3s(): boolean {
  const result = spawnSync("k3s", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
  return result.error === undefined && result.status === 0;
}

function step(text: string): void {
  println(`==> ${text}`);
}

async function install(args: Args, configPath: string): Promise<void> {
  installK3s();
  await installDaemon(args, configPath);
}

/**
 * The services run on K3s: installs it with its own script when this machine has none.
 * K3s reads the drop-in that turns off its Traefik and service load balancer first;
 * a K3s that ran before restarts once to drop them.
 */
function installK3s(): void {
  const dropIn = K3S_DROP_IN;
  const dir = path.dirname(dropIn);
  withContext(`creating ${dir}`, () => fs.mkdirSync(dir, { recursive: true }));
  const changed = writeIfChanged(dropIn, K3S_DISABLE, 0o644);
  if (hasK3s()) {
    step("K3s is installed");
    if (changed) {
      step("Restarting K3s without Traefik and its load balancer, which hold ports 80 and 443");
      withContext("restarting K3s", () => sh("systemctl", ["restart", "k3s"], 300));
    }
    const tries = changed ? "60" : "1";
    const released = withContext("removing Traefik's service", () =>
      shQuiet("sh", ["-c", TRAEFIK_RELEASE, "sh", tries], 300),
    );
    if (released.trim() !== "") {
      step("Released Traefik's leftover service");
    }
    return;
  }
  step("Installing K3s");
  withContext("installing K3s", () => sh("sh", ["-c", K3S_INSTALL], 1800));
  withContext("K3s must be installed on this machine", () => sh("k3s", ["--version"], 60));
}

async function installDaemon(args: Args, configPath: string): Promise<void> {
  step("Installing the omzero binary");
  const current = withContext("finding this executable", () => currentExe());
  let changed = await layOut(layout.Layout.standard(), current, standardLinks());
  const webDir = isDir(WEB) ? WEB : undefined;
  for (const dir of [ETC, "/var/lib/omegastar-zero"]) {
    withContext(`creating ${dir}`, () => fs.mkdirSync(dir, { recursive: true }));
    fs.chmodSync(dir, 0o700);
  }
  const before = readToString(configPath) ?? "";
  await withContextAsync("writing server.toml", async () => serverfile.init(configPath, args.port, webDir));
  changed = before !== (readToString(configPath) ?? "") || changed;
  const env = envFile(args);
  if (env !== undefined) {
    changed = writeIfChanged(path.join(ETC, "env"), env, 0o600) || changed;
  }
  changed = writeIfChanged(UNIT_FILE, unit(configPath), 0o644) || changed;
  const config: Config = await Config.load(configPath);
  const dataDir: string = config.dataDir;
  const standard: Layout = layout.Layout.standard();
  const finisher = path.join(await standard.current(), unpack.BINARY);
  await withContextAsync("writing the update unit", async () =>
    systemd.writeUpdateUnit(UNIT, finisher, await job.Job.path(dataDir)),
  );
  // systemd keeps the listening sockets while the server restarts, so restarts and updates refuse no connection.
  changed = withContext("writing the listening socket drop-in", () => systemd.writeListenDropIn(UNIT, finisher)) || changed;
  step("Starting the omegastar-zero service");
  sh("systemctl", ["daemon-reload"], 120);
  sh("systemctl", ["enable", UNIT], 120);
  if (!changed) {
    sh("systemctl", ["start", UNIT], 120);
    return;
  }
  const stale: string = await pairing.path(dataDir);
  try {
    fs.unlinkSync(stale);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw context(`removing ${stale}`, error);
    }
  }
  sh("systemctl", ["restart", UNIT], 120);
}

/** Where the command, the progress view and the web app are linked from. */
export interface Links {
  bin: string;
  tui: string;
  web: string;
}

function standardLinks(): Links {
  return { bin: BIN, tui: TUI, web: WEB };
}

/**
 * Puts the release `exe` came from under `versions/`, with the progress view and the web app beside it, and makes it
 * current.
 * Links the command, the progress view and the web app through `current`, so the server can later switch it.
 * True when the release that runs changed.
 */
export async function layOut(releases: Layout, exe: string, links: Links): Promise<boolean> {
  const before: string | undefined = (await releases.currentDir()) ?? undefined;
  const tui = withFileName(exe, TUI_NAME);
  const web = withFileName(exe, WEB_NAME);
  const files = { binary: exe, tui, web };
  const dir: string = await withContextAsync("laying out the release", async () =>
    releases.copyInRelease(CURRENT, files),
  );
  await releases.switch(dir);
  let changed = before !== dir;
  changed = (await releases.linkToCurrent(links.bin, unpack.BINARY)) || changed;
  if (isFile(path.join(dir, TUI_NAME))) {
    await releases.linkToCurrent(links.tui, TUI_NAME);
  }
  if (isDir(path.join(dir, WEB_NAME))) {
    changed = (await releases.linkToCurrent(links.web, WEB_NAME)) || changed;
  }
  try {
    await releases.pruneReleases();
  } catch (error) {
    println(`Could not remove old releases: ${updateChain(error)}`);
  }
  return changed;
}

/** `UpdateError::chain`: the error and its causes on one line. */
function updateChain(error: unknown): string {
  const own = (error as { chain?: unknown } | null)?.chain;
  if (typeof own === "function") return String(own.call(error));
  return chain(error);
}

/** The progress view: next to this executable, else where `omzero install` puts it. */
export function tuiPath(exe: string | undefined, installed: string): string | undefined {
  const candidates = exe === undefined ? [installed] : [withFileName(exe, TUI_NAME), installed];
  return candidates.find((candidate) => isFile(candidate));
}

/** Shows the full-screen view until the person quits or setup is done; false when it is missing or failed. */
function screen(code: PairingCode, base: string): boolean {
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    return false;
  }
  let exe: string | undefined;
  try {
    exe = currentExe();
  } catch {
    exe = undefined;
  }
  const tui = tuiPath(exe, TUI);
  if (tui === undefined) return false;
  const result = spawnSync(tui, [], {
    env: {
      ...process.env,
      OMZ_TUI_URL: base,
      OMZ_TUI_FINGERPRINT: code.f,
      OMZ_TUI_SETUP_TOKEN: code.t,
    },
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    println(`Could not start ${tui}: ${result.error.message}; following with plain lines.`);
    return false;
  }
  const status: ExitStatus = { code: result.status, signal: result.signal };
  if (success(status)) return true;
  println(`The progress screen stopped (${displayStatus(status)}); following with plain lines.`);
  return false;
}

export function writeIfChanged(file: string, contents: string, mode: number): boolean {
  if (readToString(file) === contents) return false;
  withContext(`writing ${file}`, () => fs.writeFileSync(file, contents));
  fs.chmodSync(file, mode);
  return true;
}

/** K3s's own installer, which starts it as the `k3s` service. */
const K3S_INSTALL = "curl -sfL https://get.k3s.io | sh -";

/**
 * Traefik's service keeps the load balancer's finalizer once the load balancer is off, so its removal never ends
 * and K3s retries the uninstall for good. Releases it once the removal has started, checking `$1` times 2 seconds apart.
 */
const TRAEFIK_RELEASE = `for _ in $(seq "$1"); do
  k3s kubectl get --raw=/readyz >/dev/null 2>&1 || { sleep 2; continue; }
  k3s kubectl -n kube-system get service traefik >/dev/null 2>&1 || exit 0
  if [ -n "$(k3s kubectl -n kube-system get service traefik -o jsonpath='{.metadata.deletionTimestamp}')" ]; then
    exec k3s kubectl -n kube-system patch service traefik --type=merge -p '{"metadata":{"finalizers":null}}'
  fi
  sleep 2
done`;

/** The K3s configuration drop-in the installer writes. */
const K3S_DROP_IN = "/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml";

/**
 * K3s's bundled Traefik answers ports 80 and 443 through its service load balancer, ahead of the server's own
 * listener, so the domain and Let's Encrypt never reach the server. The services use neither.
 */
const K3S_DISABLE =
  "# Written by the omegastar-zero installer: the server answers ports 80 and 443 on this node.\n" +
  "disable:\n  - traefik\n  - servicelb\n";

export function unit(configPath: string): string {
  return (
    "[Unit]\n" +
    "Description=Omegastar Zero server\n" +
    "Wants=network-online.target\n" +
    "After=network-online.target k3s.service\n" +
    "\n" +
    "[Service]\n" +
    `EnvironmentFile=-${ETC}/env\n` +
    `ExecStart=${BIN} serve --config ${configPath}\n` +
    "Restart=always\n" +
    "RestartSec=2\n" +
    "KillMode=process\n" +
    "LimitNOFILE=65536\n" +
    "\n" +
    "[Install]\n" +
    "WantedBy=multi-user.target\n"
  );
}

/** Rust `config.listen.port()`: the port of the `SocketAddr` the server listens on. */
function listenPort(config: Config): number {
  const listen: unknown = config.listen;
  if (typeof listen === "string") return Number(listen.slice(listen.lastIndexOf(":") + 1));
  if (typeof listen === "object" && listen !== null) {
    const port: unknown = (listen as { port?: unknown }).port;
    if (typeof port === "function") return Number(port.call(listen));
    if (typeof port === "number") return port;
  }
  return 7443;
}

/** Whether the server on this machine answers in ready mode, judged by its own certificate. */
async function isReady(config: Config, signal?: AbortSignal): Promise<boolean> {
  const base = `https://127.0.0.1:${listenPort(config)}`;
  let pinned: string;
  try {
    pinned = await fingerprint(config);
  } catch {
    return false;
  }
  let client: Awaited<ReturnType<typeof pinnedClient>>;
  try {
    client = await pinnedClient(pinned);
  } catch {
    return false;
  }
  try {
    const answer: { mode: string } = await health(client, base, { signal });
    return answer.mode === "ready";
  } catch {
    return false;
  }
}

/** Waits `ms`, or less when `signal` aborts; the timer never outlives the abort. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Settles when `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * The pairing code once the server wrote it; `undefined` when setup is already complete.
 * Reports every `PROGRESS_EVERY` while waiting.
 * `limit` is in milliseconds. At the limit, it cancels the wait and its health request.
 */
export async function waitForCode(config: Config, limit: number): Promise<PairingCode | undefined> {
  const started = performance.now();
  let said = 0;
  const signal = AbortSignal.timeout(limit);
  const search = async (): Promise<PairingCode | undefined> => {
    while (!signal.aborted) {
      try {
        const code: PairingCode = await pairing.load(config.dataDir);
        return code;
      } catch {
        // Not written yet.
      }
      if (await isReady(config, signal)) {
        return undefined;
      }
      if (signal.aborted) break;
      const waited = performance.now() - started;
      if (waited >= said + PROGRESS_EVERY) {
        said = waited;
        println(stillStarting(waited));
      }
      await sleep(500, signal);
    }
    return undefined;
  };
  let found: PairingCode | undefined;
  let done = false;
  await Promise.race([
    search().then((code) => {
      if (!signal.aborted) {
        found = code;
        done = true;
      }
    }),
    aborted(signal),
  ]);
  if (!done) {
    return withContext(
      `the server wrote no pairing code in ${minutes(limit)}; see \`journalctl -u omegastar-zero\``,
      () => {
        throw new Error("deadline has elapsed");
      },
    );
  }
  return found;
}

/** `waited` is in milliseconds. */
export function stillStarting(waited: number): string {
  return `Waiting for the server to start (${minutes(waited)} so far). The first start downloads the service images.`;
}

/** `4m 05s`, from milliseconds. */
export function minutes(time: number): string {
  const secs = Math.floor(time / 1000);
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
}

export async function follow(config: Config, view: View): Promise<void> {
  const code = await waitForCode(config, FIRST_START);
  if (code === undefined) {
    println("Setup is complete. Sign in with the app.");
    return;
  }
  const base = `https://127.0.0.1:${code.p}`;
  if (view === "Screen" && screen(code, base)) {
    return;
  }
  const client = await pinnedClient(code.f);
  println("");
  println(`Pairing code: ${pairing.PairingCode.encode(code)}`);
  println(`In a browser:  ${pairing.PairingCode.installUrl(code)}`);
  println("");
  const printer = new Printer();
  for (;;) {
    let state: Progress | undefined;
    let failure: string | undefined;
    try {
      state = await fetchState(client, base, undefined);
    } catch (error) {
      // `{error:#}` of a thiserror enum: only its own message.
      failure = error instanceof Error ? error.message : String(error);
    }
    if (state !== undefined) {
      for (const line of printer.lines(state)) {
        println(line);
      }
      if (state.done) {
        println("Setup is complete. Sign in with the app.");
        return;
      }
    } else if (failure !== undefined) {
      const line = printer.waiting(failure);
      if (line !== undefined) println(line);
    }
    await sleep(1000);
  }
}

/** A step's status in the setup progress object (wire spelling). */
export type Status = "pending" | "running" | "done" | "failed";
/** An input the server waits for (wire spelling). */
export type Need = "database" | "domain" | "sso" | "admin";

/** The parts of the setup progress object the printer reads. */
export interface Progress {
  steps: readonly { id: string; label: string; status: Status; progress: number; detail: string }[];
  needs?: Need | null;
  done: boolean;
}

/** Turns successive progress objects into lines: one per status change, and every 10 % of a running step. */
export class Printer {
  private readonly seen = new Map<string, [Status, number]>();
  private needs: Need | undefined = undefined;
  private error: string | undefined = undefined;

  lines(state: Progress): string[] {
    this.error = undefined;
    const out: string[] = [];
    for (const item of state.steps) {
      const bucket = item.status === "running" ? Math.floor(item.progress / 10) : 0;
      if (item.status === "pending") continue;
      const was = this.seen.get(item.id);
      this.seen.set(item.id, [item.status, bucket]);
      if (was !== undefined && was[0] === item.status && was[1] === bucket) continue;
      let line = `[${item.status}] ${item.label}`;
      if (item.status === "running" && item.progress > 0) {
        line = `${line} ${item.progress}%`;
      }
      if (item.detail !== "") {
        line = `${line}: ${item.detail}`;
      }
      out.push(line);
    }
    const needs = state.needs ?? undefined;
    if (this.needs !== needs) {
      this.needs = needs;
      if (needs !== undefined) out.push(waitingFor(needs));
    }
    return out;
  }

  /** A line for a failed request, once per distinct message. */
  waiting(error: string): string | undefined {
    if (this.error === error) return undefined;
    this.error = error;
    return `Waiting for the server: ${error}`;
  }
}

function waitingFor(need: Need): string {
  const what = {
    database: "the PostgreSQL connection string",
    domain: "a domain, or the choice to skip it",
    sso: "Google sign-in settings, or the choice to skip them",
    admin: "the first admin account",
  }[need];
  return `Waiting for ${what}: continue in the app with the pairing code above.`;
}

// Helpers standing in for Rust std.

/** Rust `fs::read_to_string(..).ok()`: undefined when unreadable or not UTF-8. */
function readToString(file: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  } catch {
    return undefined;
  }
}

/** Rust `Path::is_file` (follows links). */
function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Rust `Path::is_dir` (follows links). */
function isDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Rust `Path::with_file_name`. */
function withFileName(file: string, name: string): string {
  return path.join(path.dirname(file), name);
}

/** Rust `env::current_exe`: `/proc/self/exe` on Linux. */
function currentExe(): string {
  if (process.platform === "linux") {
    return fs.readlinkSync("/proc/self/exe");
  }
  return process.execPath;
}

/** Writes all of `text` to file descriptor `fd` before going on, so it stays in order with child processes' output. */
function writeAll(fd: number, text: string): void {
  let bytes = Buffer.from(text, "utf8");
  while (bytes.length > 0) {
    try {
      const written = fs.writeSync(fd, bytes);
      bytes = bytes.subarray(written);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
    }
  }
}

function print(text: string): void {
  writeAll(1, text);
}

function println(text: string): void {
  writeAll(1, `${text}\n`);
}
