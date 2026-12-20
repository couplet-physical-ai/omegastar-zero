// Updates from the command line.
// `omzero server update …` runs the `server.update.*` operations for a server.
// It follows the update until the new server runs or the old one returns.
// `omzero self-update` updates this command on a user's machine.
// `omzero update-finish` runs the update unit's final server-side step.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import * as update from "../lib/update/index.ts";
import type { ApiRequest } from "../modules/mcp/index.ts";
import type { client as setupClient } from "../modules/setup/index.ts";
import { type Auth, Client, request } from "./client.ts";
import { bail, chain, displayError, withContext, withContextAsync } from "./errors.ts";
import { asStr, asU64, get, integerOf, type Json, pointer } from "./json.ts";
import { type Output, render } from "./render.ts";

const STATUS = "/api/v1/server/update";
const SETTINGS = "/api/v1/server/update/settings";
/** How often `apply` looks at the update, in milliseconds. */
const POLL_MS = 2000;
const BEST: Auth = "Best";
/** The latest release run with npx, as docs/install.md writes it: the release archive, since npm has no package of that name. */
const NPX_LATEST = `\`npx -y https://github.com/${update.release.REPO}/releases/latest/download/omegastar-zero.tgz\``;

/** `#[derive(Subcommand)] enum UpdateCommand`. */

export type UpdateCommand =
  /** Show the version the server runs, the latest release, the last update and the settings */
  | { kind: "Status" }
  /** Look for a new release now */
  | { kind: "Check" }
  /** Install the latest release now: download, check, switch, restart, roll back when it does not come up */
  | {
      kind: "Apply";
      /** The version you expect; stops when the latest release is another one (`--version`) */
      version?: string;
      /** Return once the update started instead of following it (`--no-wait`) */
      noWait: boolean;
      /** How long to follow it, in seconds (`--timeout`, default 900) */
      timeout: number;
    }
  /** Show how the server looks for and installs updates; `settings set` changes it */
  | { kind: "Settings"; command?: SettingsCommand };

/** `#[derive(Subcommand)] enum SettingsCommand`. */
export type SettingsCommand =
  /** Change the settings; what you leave out stays as it is */
  {
    kind: "Set";
    /** Look for new releases on a schedule: on or off (`--check`, clap `BoolishValueParser`) */
    check?: boolean;
    /** Hours between checks, 1 to 24 (`--check-every-hours`, a `u8` in 1..=24) */
    checkEveryHours?: number;
    /** Install new releases without asking, in the maintenance window: on or off (`--auto-install`, boolish) */
    autoInstall?: boolean;
    /** The maintenance window's start, HH:MM in the server's local time (`--window`) */
    window?: string;
  };

/** The request a command sends. */
export function toRequest(command: UpdateCommand): ApiRequest {
  switch (command.kind) {
    case "Status":
      return request("GET", STATUS, undefined);
    case "Check":
      return request("POST", `${STATUS}/check`, undefined);
    case "Apply":
      return request("POST", `${STATUS}/apply`, { version: command.version ?? null });
    case "Settings": {
      const set = command.command;
      if (set === undefined) {
        return request("GET", SETTINGS, undefined);
      }
      const body: Record<string, Json> = {};
      const put = (key: string, value: Json | undefined): void => {
        if (value !== undefined && value !== null) {
          body[key] = value;
        }
      };
      put("check", set.check);
      put("check_every_hours", set.checkEveryHours);
      put("auto_install", set.autoInstall);
      put("window", set.window);
      return request("PATCH", SETTINGS, body);
    }
  }
}

function text(value: unknown, at: string): string {
  return asStr(pointer(value, at)) ?? "";
}

function on(value: unknown, at: string): boolean {
  return pointer(value, at) === true;
}

/** `Value::as_u64` shown with `{}`: the exact digits, also past 2^53. */
function u64Text(value: unknown): string | undefined {
  if (asU64(value) === undefined) {
    return undefined;
  }
  return String(integerOf(value));
}

/** `0.2.4 → 0.2.5: downloading (45%)`, or `0.2.4 → 0.2.5: rolled back: <why>`. */
export function runLine(updateRun: unknown): string {
  const phase = text(updateRun, "/phase").replaceAll("_", " ");
  const percent = u64Text(get(updateRun, "progress"));
  const progress = percent === undefined ? "" : ` (${percent}%)`;
  const outcome = text(updateRun, "/outcome").replaceAll("_", " ");
  const detail = text(updateRun, "/detail");
  const versions = `${text(updateRun, "/from")} → ${text(updateRun, "/to")}`;
  if (outcome === "") {
    return detail === "" ? `${versions}: ${phase}${progress}` : `${versions}: ${detail}${progress}`;
  }
  return detail === "" ? `${versions}: ${outcome}` : `${versions}: ${outcome}: ${detail}`;
}

/** The settings in a line. */
export function settingsLine(settings: unknown): string {
  const checks = on(settings, "/check")
    ? `checks every ${u64Text(get(settings, "check_every_hours")) ?? "0"} h`
    : "automatic checks off";
  const installs = on(settings, "/auto_install") ? "installs on its own" : "installs when an admin says";
  return `${checks}; ${installs}; window ${text(settings, "/window")}`;
}

/** A value that is there and not `null`: `value.get(key).filter(|v| !v.is_null())`. */
function present(value: unknown, key: string): Json | undefined {
  const found = get(value, key);
  return found === null ? undefined : found;
}

/** The status as lines for people. */
export function statusSummary(view: unknown): string {
  const lines = [`version      ${text(view, "/current")}`];
  const found = present(view, "latest");
  let latest: string;
  if (found === undefined) {
    latest = "not checked yet";
  } else {
    let state: string;
    if (on(view, "/installable")) {
      state = "ready to install: `omzero server update apply`";
    } else if (on(view, "/available")) {
      state = "needs the installer";
    } else {
      state = "up to date";
    }
    latest = `${text(found, "/version")} (${state})`;
  }
  lines.push(`latest       ${latest}`);
  const blocked = text(view, "/blocked");
  if (blocked !== "") {
    lines.push(`why          ${blocked}`);
  }
  const notes = text(view, "/latest/notes_url");
  if (notes !== "") {
    lines.push(`notes        ${notes}`);
  }
  lines.push(`checked      ${orNever(text(view, "/checked_at"))}`);
  const error = text(view, "/check_error");
  if (error !== "") {
    lines.push(`check failed ${error}`);
  }
  lines.push(`source       ${text(view, "/source")}`);
  const updateRun = present(view, "run");
  if (updateRun !== undefined) {
    lines.push(`update       ${runLine(updateRun)}`);
  }
  const settings = get(view, "settings") ?? null;
  lines.push(`settings     ${settingsLine(settings)}`);
  return lines.join("\n");
}

function orNever(at: string): string {
  return at === "" ? "never" : at;
}

/** How a followed update ended, when it did: true for the new version running. */
export function ended(view: unknown, target: string): boolean | undefined {
  const updateRun = present(view, "run");
  if (updateRun === undefined) {
    return undefined;
  }
  if (text(updateRun, "/to") !== target) {
    return undefined;
  }
  switch (text(updateRun, "/outcome")) {
    case "done":
      return true;
    case "rolled_back":
    case "failed":
      return false;
    default:
      return undefined;
  }
}

/** `view.get("run").map_or_default(run_line)`: a `null` run still makes a line, a missing one none. */
function runOf(view: unknown): string {
  const updateRun = get(view, "run");
  return updateRun === undefined ? "" : runLine(updateRun);
}

/** `omzero server update …`. */
export async function run(command: UpdateCommand, output: Output): Promise<void> {
  const client = await Client.loadFromEnv();
  const answer: unknown = await client.send(toRequest(command), BEST);
  let wait = false;
  let limitMs = 0;
  if (command.kind === "Apply") {
    wait = !command.noWait;
    limitMs = command.timeout * 1000;
  }
  if (wait) {
    return follow(answer, limitMs, output);
  }
  let shown: string;
  if (output === "Json") {
    shown = render(answer, output);
  } else if (command.kind === "Settings") {
    shown = settingsLine(answer);
  } else {
    shown = statusSummary(answer);
  }
  process.stdout.write(`${shown}\n`);
  const note = output === "Json" || command.kind === "Settings" ? undefined : rolledBackNote(answer);
  if (note !== undefined) process.stderr.write(`${note}\n`);
}

/**
 * A note when the last update ended but the server runs another version, as after a rollback by hand.
 * It goes to standard error, so the status lines stay as they were.
 */
export function rolledBackNote(view: unknown): string | undefined {
  const updateRun = present(view, "run");
  // Only an update that says it finished with the new version; the other outcomes already say the old one runs.
  if (updateRun === undefined || text(updateRun, "/outcome") !== "done") return undefined;
  const current = text(view, "/current");
  const to = text(updateRun, "/to");
  if (to === "" || current === "" || to === current) return undefined;
  return `note: the server runs ${current}, not ${to}: it went back to ${current} after this update (a rollback)`;
}

/**
 * Follows an update until it ends or `limitMs` passes.
 * The server restarts on the way, so a failed request only means it is not back yet.
 * The client is made again each time, since local root access gets a new token on every start.
 */
async function follow(started: unknown, limitMs: number, output: Output): Promise<void> {
  const target = text(started, "/run/to");
  process.stderr.write(`updating the server from ${text(started, "/current")} to ${target}\n`);
  const deadline = performance.now() + limitMs;
  let said = "";
  let view: unknown = started;
  for (;;) {
    const done = ended(view, target);
    if (done !== undefined) {
      if (output === "Json") {
        process.stdout.write(`${render(view, output)}\n`);
      }
      const line = runOf(view);
      if (!done) {
        bail(line);
      }
      if (line !== said) {
        process.stderr.write(`${line}\n`);
      }
      return;
    }
    if (performance.now() >= deadline) {
      bail("the update is still running; follow it with `omzero server update status`");
    }
    await Bun.sleep(POLL_MS);
    let now: string;
    try {
      view = await poll();
      now = runOf(view);
    } catch {
      now = "the server is restarting…";
    }
    const finished = ended(view, target) === false;
    if (now !== said && !finished) {
      process.stderr.write(`${now}\n`);
    }
    said = now;
  }
}

async function poll(): Promise<unknown> {
  return (await Client.loadFromEnv()).send(request("GET", STATUS, undefined), BEST);
}

/** The error and its causes on one line: the error's own `chain()` when it has one, else anyhow's `{:#}`. */
function chainOf(error: unknown): string {
  const own = (error as { chain?: unknown } | null | undefined)?.chain;
  if (typeof own === "function") {
    return String(own.call(error));
  }
  return chain(error);
}

type HttpFetch = ReturnType<typeof setupClient.pinnedClient>;

/** The pinned client's whole-request bound (`pinned_client`'s `.timeout(20 s)`); the signal cancels the request. */
const HEALTH_TIMEOUT_MS = 20_000;

/** The daemon on this machine, asked over the loopback with its pinned certificate. */
export class Loopback implements update.finish.Probe {
  constructor(
    private readonly client: HttpFetch,
    private readonly base: string,
    private readonly ask: typeof setupClient.health,
  ) {}

  async health(): Promise<update.finish.Health> {
    try {
      const answer = await this.ask(this.client, this.base, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      return { kind: "answered", version: answer.version };
    } catch (error) {
      return { kind: "silent", why: chainOf(error) };
    }
  }
}

/** `omzero update-finish --job <path>`: the update unit's step. */
export async function finish(jobPath: string): Promise<void> {
  // `install_crypto_provider()`: Bun has its TLS built in.
  const loaded = await lib(() => update.job.Job.load(jobPath));
  if (loaded === undefined || loaded === null) {
    bail(`there is no update job at ${jobPath}`);
  }
  const setup = (await import("../modules/setup/index.ts")).client;
  const client = await lib(() => setup.pinnedClient(loaded.fingerprint));
  const finisher = new update.finish.Finisher({
    units: new update.systemd.Systemd(),
    probe: new Loopback(client, loaded.base, setup.health),
    pollMs: POLL_MS,
  });
  const done = await lib(() => finisher.run(jobPath));
  process.stdout.write(`${done.detail}\n`);
  if (done.outcome === "done") {
    return;
  }
  bail(`the update did not finish: ${done.detail}`);
}

/** `omzero self-update` (clap `Args`). */
export interface SelfUpdateArgs {
  /** Only say whether a newer omzero is out (`--check`) */
  check: boolean;
}

/** Why this omzero must not replace itself, if it must not. */
export function selfUpdateRefusal(exe: string): string | undefined {
  if (isSome(update.layout.Layout.ofExe(exe))) {
    return (
      "this omzero is the server's own: update the server (Settings, Server, Updates, or " +
      "`sudo omzero server update apply`) and this command follows it"
    );
  }
  if (exe.includes("/omegastar-zero/bin/")) {
    return `this omzero runs from the npm installer's cache: ${NPX_LATEST} runs the latest release`;
  }
  return undefined;
}

/**
 * `omzero self-update`: the latest release's omzero for this machine, checked against `SHA256SUMS`.
 * It takes the place of this one.
 */
export async function selfUpdate(args: SelfUpdateArgs): Promise<void> {
  const exe = withContext("finding this executable", () => fs.realpathSync.native(currentExe()));
  const why = selfUpdateRefusal(exe);
  if (why !== undefined) {
    bail(why);
  }
  const http = await lib(() => update.release.httpClient());
  const source = update.Source.fromEnv((name: string) => process.env[name]);
  const found = await withContextAsync(
    () => `asking ${source.describe()} for the latest release`,
    () => lib(() => update.release.latest(http, source)),
  );
  const newest = await lib(() => update.Version.parse(found.version));
  const current = await lib(() => update.Version.parse(update.CURRENT));
  if (order(newest, current) <= 0) {
    process.stdout.write(`omzero ${update.CURRENT} is the latest release\n`);
    return;
  }
  if (args.check) {
    process.stdout.write(
      `omzero ${newest.toString()} is out; this one is ${update.CURRENT}. Run \`omzero self-update\` to install it.\n`,
    );
    return;
  }
  const name = await lib(() => update.sums.archiveName());
  const sumsUrl = await lib(() => update.release.Release.assetUrl(found, update.sums.SUMS));
  const listed = await lib(() => update.release.fetch(http, sumsUrl));
  const expected = await lib(() => update.sums.expected(lossy(listed), name));
  const dir = parent(exe);
  if (dir === undefined) {
    bail("this executable has no directory");
  }
  const archive = path.join(dir, `.${name}.${process.pid}`);
  const wanted: Wanted = {
    url: await lib(() => update.release.Release.assetUrl(found, name)),
    expected,
    version: found.version,
  };
  let failure: { error: unknown } | undefined;
  try {
    await replace(http, wanted, archive, exe);
  } catch (error) {
    failure = { error };
  }
  try {
    fs.unlinkSync(archive);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`warning: cannot remove ${archive}: ${displayError(error)}\n`);
    }
  }
  if (failure !== undefined) {
    throw failure.error;
  }
  process.stdout.write(`omzero ${update.CURRENT} → ${newest.toString()}: ${exe}\n`);
}

function writableHint(dir: string): string {
  return `replacing omzero in ${dir}; if you may not write there, run \`sudo omzero self-update\``;
}

/** The archive to download: where, its checksum and the version it holds. */
export interface Wanted {
  url: string;
  expected: string;
  version: string;
}

/**
 * Downloads the archive to `archive`, checks it, and puts its omzero in place of `exe` after trying it.
 * Exported for the tests; `selfUpdate` is the command.
 */
export async function replace(
  http: update.release.HttpFetch,
  wanted: Wanted,
  archive: string,
  exe: string,
): Promise<void> {
  const { url, expected, version } = wanted;
  const tty = process.stderr.isTTY === true;
  const got = await lib(() =>
    update.release.download(http, url, archive, (progress: update.release.Progress) => {
      const percent = progress.percent();
      if (tty && percent !== undefined && percent !== null) {
        process.stderr.write(`\rdownloading omzero ${version}: ${percent}%`);
      }
    }),
  );
  if (tty) {
    process.stderr.write("\n");
  }
  if (got !== expected) {
    bail(`checksum mismatch for ${url}: expected ${expected}, got ${got}`);
  }
  const binary = await lib(() => update.unpack.readArchiveFile(archive, update.unpack.BINARY));
  const fresh = `${exe}.new`;
  const dir = parent(exe) ?? exe;
  withContext(writableHint(dir), () => fs.writeFileSync(fresh, binary));
  fs.chmodSync(fresh, 0o755);
  const said = tryVersion(fresh);
  if (!("ok" in said) || said.ok !== `omzero ${version}`) {
    fs.unlinkSync(fresh);
    bail(`the downloaded omzero does not run here (${resultText(said)})`);
  }
  withContext(writableHint(dir), () => fs.renameSync(fresh, exe));
}

/** `Command::new(fresh).arg("version").output()`, its standard output trimmed: what the new omzero says it is. */
function tryVersion(fresh: string): { ok: string } | { err: unknown } {
  const out = spawnSync(fresh, ["version"], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (out.error !== undefined) {
    return { err: out.error };
  }
  return { ok: lossy(out.stdout).trim() };
}

/** What the new omzero said, or why it could not run: `said "omzero 0.2.4"` or the spawn error. */
export function resultText(said: { ok: string } | { err: unknown }): string {
  return "ok" in said ? `said ${JSON.stringify(said.ok)}` : displayError(said.err);
}

/** The one-line hint for a CLI at `exe` older than the server it talks to. The server's own omzero follows the server, so it gets none. */
export function olderHint(exe: string, current: string, server: string): string | undefined {
  let mine: update.Version;
  let theirs: update.Version;
  try {
    mine = update.Version.parse(current);
    theirs = update.Version.parse(server);
  } catch {
    return undefined;
  }
  if (order(mine, theirs) >= 0 || isSome(update.layout.Layout.ofExe(exe))) {
    return undefined;
  }
  let how: string;
  if (selfUpdateRefusal(exe) !== undefined) {
    how = NPX_LATEST;
  } else if (process.env[update.release.BASE_ENV] !== undefined) {
    how = "`omzero self-update`";
  } else {
    how = `\`omzero self-update\` (or ${NPX_LATEST})`;
  }
  return `note: the server runs ${theirs.toString()} and this omzero is ${mine.toString()}; update it with ${how}`;
}

/** `Ord::cmp` of two versions: below zero, zero or above zero. */
function order(a: update.Version, b: update.Version): number {
  return a.cmp(b);
}

/** `Option::is_some` for a value the update library answers with `undefined` (or `null`) for none. */
function isSome(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** `env::current_exe()`: the running executable as the kernel names it. */
function currentExe(): string {
  if (process.platform === "linux") {
    return fs.readlinkSync("/proc/self/exe");
  }
  return process.execPath;
}

/** `Path::parent` of a canonical path: none for the root or an empty path. */
function parent(file: string): string | undefined {
  if (file === "" || file === "/") {
    return undefined;
  }
  const at = file.lastIndexOf("/");
  if (at < 0) {
    return "";
  }
  return at === 0 ? "/" : file.slice(0, at);
}

/** `String::from_utf8_lossy`: invalid bytes become U+FFFD and a leading BOM stays. */
function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/**
 * Runs a call into the update or setup library. Their errors carry their causes the way `UpdateError::chain` reads
 * them, so the error goes on with that whole chain as its message, as anyhow's `{:#}` shows it.
 */
async function lib<T>(f: () => T | Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (error) {
    throw flat(error);
  }
}

function flat(error: unknown): unknown {
  const own = (error as { chain?: unknown } | null | undefined)?.chain;
  return typeof own === "function" ? new Error(String(own.call(error))) : error;
}
