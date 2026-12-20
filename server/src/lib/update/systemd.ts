//! The daemon's systemd unit and the one-shot update unit beside it.
//!
//! The daemon runs as root under its unit, so it may start the update unit itself.
//! That needs no polkit rule and no sudoers entry.
//! The update unit runs outside the daemon's process group, so it lives through the restart it asks for.
//! It can then still roll back.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";

import { UpdateError } from "./errors.ts";

/// Where unit files live.
export const UNIT_DIR = "/etc/systemd/system";
/// The installer's daemon unit.
export const UNIT = "omegastar-zero.service";

/// `String::from_utf8_lossy`.
function lossy(bytes: Uint8Array | undefined): string {
  return bytes === undefined ? "" : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// `fs::read_to_string`: the text, or `undefined` when it cannot be read or is not UTF-8.
function readText(path: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch {
    return undefined;
  }
}

/// The unit this process runs under, from `/proc/self/cgroup` (`0::/system.slice/<unit>`).
export function ownUnit(): string | undefined {
  const cgroup = readText("/proc/self/cgroup");
  return cgroup === undefined ? undefined : unitOfCgroup(cgroup);
}

/// The service unit a cgroup file names.
export function unitOfCgroup(cgroup: string): string | undefined {
  for (const line of cgroup.split(/\r?\n/)) {
    const colon = line.lastIndexOf(":");
    if (colon < 0) continue;
    const path = line.slice(colon + 1);
    const unit = path
      .split("/")
      .findLast((part) => part.endsWith(".service"));
    if (unit !== undefined) return unit;
  }
  return undefined;
}

/// `omegastar-zero.service` → `omegastar-zero-update.service`.
export function updateUnit(unit: string): string {
  let name = unit;
  while (name.endsWith(".service")) name = name.slice(0, -".service".length);
  return `${name}-update.service`;
}

/// The update unit's file: runs `<bin> update-finish --job <job>` once.
export function updateUnitFile(unit: string, bin: string, job: string): string {
  return (
    `# Written by omzero: switches ${unit} to a downloaded release, restarts it and rolls back when it does not\n` +
    "# come up. The daemon starts it; nothing else does.\n" +
    "[Unit]\n" +
    `Description=Omegastar Zero server update for ${unit}\n` +
    "\n" +
    "[Service]\n" +
    "Type=oneshot\n" +
    `ExecStart=${bin} update-finish --job ${job}\n` +
    "TimeoutStartSec=20min\n"
  );
}

/// Writes the update unit for `unit` when it is missing or different; true when systemd must reload.
export function writeUpdateUnit(unit: string, bin: string, job: string): boolean {
  const path = join(UNIT_DIR, updateUnit(unit));
  const text = updateUnitFile(unit, bin, job);
  if (readText(path) === text) return false;
  try {
    writeFileSync(path, text);
  } catch (source) {
    throw new UpdateError({ kind: "Io", path, source });
  }
  return true;
}

/// The drop-in that lets the daemon keep its listening sockets in systemd's file descriptor store.
export function listenDropIn(unit: string): string {
  return join(UNIT_DIR, `${unit}.d`, "50-listen-store.conf");
}

/// The name the daemon gives its listening sockets in the store (`FDNAME=`), one name for all of them.
export const LISTEN_FDNAME = "omz-listen";

/// The file a release that takes its listening sockets from the store has in its directory.
/// The drop-in looks for it in the release about to start, which costs one `stat`.
/// A release writes it into its own directory.
/// The installer does so when it lays the release out, an update when it tries `omzero version` before the switch,
/// and the server when it starts as the service. No older release has it.
export const LISTEN_STORE_FILE = "omz-listen-store";
/// What the file holds; only its presence counts.
export const LISTEN_STORE_MARK = "omz-listen-store/1";

/// Writes [`LISTEN_STORE_FILE`] into the release directory `dir` when it is missing; true when it wrote it.
export function markListenStore(dir: string): boolean {
  const path = join(dir, LISTEN_STORE_FILE);
  if (existsSync(path)) return false;
  try {
    writeFileSync(path, `${LISTEN_STORE_MARK}\n`, { mode: 0o644 });
  } catch (source) {
    throw new UpdateError({ kind: "Io", path, source });
  }
  return true;
}

/// The directory of this process's own `omzero` when it lies inside one of `within`, a layout's versions and staging.
/// An `omzero` elsewhere, such as a download run by hand, gets `undefined`, as does `bun` running the source.
export function ownReleaseDir(within: readonly string[], exe: string = process.execPath): string | undefined {
  let dir: string;
  try {
    const real = realpathSync(exe);
    if (basename(real) !== "omzero") return undefined;
    dir = dirname(real);
  } catch {
    return undefined;
  }
  const inside = within.some((root) => {
    try {
      return dir.startsWith(`${realpathSync(root)}/`);
    } catch {
      return false;
    }
  });
  return inside ? dir : undefined;
}

/// The drop-in's file.
/// The daemon hands its listening sockets to systemd's file descriptor store.
/// systemd keeps them open while the daemon restarts: a stop and a start, an update, or a crash and `Restart=always`.
/// It passes them to the next process in `LISTEN_FDS`.
/// Connections that arrive in between wait in the socket's queue instead of being refused.
///
/// `NotifyAccess=all` lets the daemon's `systemd-notify` child store them.
/// A release that does not take them binds the port itself.
/// Before such a release starts, the stored sockets are dropped, so the port is free for it.
/// A rollback by hand, the 0.2 installer and an automatic rollback all start such a release.
export function listenDropInFile(bin: string): string {
  return (
    "# Written by omzero: systemd keeps the server's listening sockets while it restarts, so a restart or an update\n" +
    "# refuses no connection. A release that binds its port itself starts with the sockets dropped.\n" +
    "[Service]\n" +
    "FileDescriptorStoreMax=64\n" +
    "FileDescriptorStorePreserve=restart\n" +
    "NotifyAccess=all\n" +
    `ExecStartPre=+/bin/sh -c 'test -e ${join(dirname(bin), LISTEN_STORE_FILE)} || systemd-notify FDSTOREREMOVE=1 FDNAME=${LISTEN_FDNAME} || true'\n`
  );
}

/// Writes the drop-in for `unit` when missing or different; true when systemd must reload. `bin` is the release's
/// `omzero` behind the `current` link (`<root>/current/omzero`), so the check follows a rollback.
export function writeListenDropIn(unit: string, bin: string): boolean {
  const path = listenDropIn(unit);
  const text = listenDropInFile(bin);
  if (readText(path) === text) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  } catch (source) {
    throw new UpdateError({ kind: "Io", path, source });
  }
  return true;
}

/// How Rust's `ExitStatus` prints: `exit status: 1`, or `signal: 9 (SIGKILL)`.
function exitStatus(code: number | null, signal: string | number | null | undefined): string {
  if (code !== null) return `exit status: ${code}`;
  const signals = constants.signals as Record<string, number | undefined>;
  if (typeof signal === "string") {
    const number = signals[signal];
    return number === undefined ? `signal: ${signal}` : `signal: ${number} (${signal})`;
  }
  if (typeof signal === "number") {
    const name = Object.keys(signals).find((key) => signals[key] === signal);
    return name === undefined ? `signal: ${signal}` : `signal: ${signal} (${name})`;
  }
  return "exit status: unknown";
}

/// `timeout --kill-after=10 <seconds> <program> <args…>`, its output captured and stdin closed (`Command::output`).
/// Rust ran this on one runtime worker; here the child runs while the event loop keeps serving.
async function spawn(program: string, args: readonly string[], seconds: number) {
  let child;
  try {
    // The environment as it is now, as Rust's `Command` read it at spawn time (Bun's default is the start-up one).
    child = Bun.spawn(["timeout", "--kill-after=10", String(seconds), program, ...args], {
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (source) {
    throw new UpdateError({ kind: "Io", path: program, source });
  }
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).bytes(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode: child.exitCode, signalCode: child.signalCode };
}

/// Runs a command with a time limit, failing with what it printed.
/// `timeout --kill-after=10 <seconds>` stops it at the limit.
/// If it lingers, it is killed 10 s later, as in the Rust build.
export async function runCommand(program: string, args: readonly string[], seconds: number): Promise<string> {
  const command = `${program} ${args.join(" ")}`;
  const out = await spawn(program, args, seconds);
  const stdout = lossy(out.stdout).trim();
  if (out.exitCode === 0) return stdout;
  const stderr = lossy(out.stderr).trim();
  const output = [stdout, stderr, exitStatus(out.exitCode, out.signalCode)]
    .filter((text) => text !== "")
    .join("; ");
  throw new UpdateError({ kind: "Command", command, output });
}

/// Makes systemd read changed unit files.
export async function reloadUnits(seconds = 60): Promise<void> {
  await runCommand("systemctl", ["daemon-reload"], seconds);
}

/// The store size the drop-in sets; systemd shows it once it loaded the drop-in.
const LISTEN_STORE_MAX = "64";

/// Whether systemd runs `unit` with the drop-in loaded: no reload pending, and the drop-in's store and notify access.
async function listenStoreLoaded(unit: string, seconds: number): Promise<boolean> {
  const shown = await runCommand(
    "systemctl",
    ["show", unit, "--property=NeedDaemonReload", "--property=FileDescriptorStoreMax", "--property=NotifyAccess"],
    seconds,
  );
  const value = new Map(
    shown.split("\n").map((line) => {
      const eq = line.indexOf("=");
      return eq === -1 ? [line, ""] : [line.slice(0, eq), line.slice(eq + 1)];
    }),
  );
  return (
    value.get("NeedDaemonReload") === "no" &&
    value.get("FileDescriptorStoreMax") === LISTEN_STORE_MAX &&
    value.get("NotifyAccess") === "all"
  );
}

/// Makes systemd load the listening socket drop-in of `unit`; `written` says it was just written.
/// A drop-in already on disk may still be unloaded.
/// That happens when the server died between writing it and reloading systemd, for example killed during its first start.
/// So systemd is asked either way, and reloaded when it has not loaded the drop-in.
/// Answers `loaded` when systemd had it, `reloaded` when a reload loaded it, and `unloaded` when it still lacks it.
/// Only the first two let the sockets into the store.
/// `seconds` bounds each systemctl call.
export async function loadListenStore(
  unit: string,
  written: boolean,
  seconds?: { show: number; reload: number },
): Promise<"loaded" | "reloaded" | "unloaded"> {
  const limit = seconds ?? { show: 30, reload: 60 };
  if (!written && (await listenStoreLoaded(unit, limit.show))) return "loaded";
  await reloadUnits(limit.reload);
  return (await listenStoreLoaded(unit, limit.show)) ? "reloaded" : "unloaded";
}

/// Starts the update unit of `unit` and returns at once.
export async function startUpdateUnit(unit: string): Promise<void> {
  await runCommand("systemctl", ["start", "--no-block", updateUnit(unit)], 60);
}

/// Whether systemd still runs `unit` or is starting or stopping it (`ActiveState` other than inactive or failed).
/// When systemd cannot be asked, the answer is yes, so a caller keeps waiting as before.
export async function unitBusy(unit: string): Promise<boolean> {
  try {
    const state = await runCommand("systemctl", ["show", unit, "--property=ActiveState", "--value"], 30);
    return state !== "inactive" && state !== "failed";
  } catch {
    return true;
  }
}

/// What the update unit does to the daemon's unit, so tests can stand in for systemd.
export interface Units {
  /// Restarts `unit` and waits for systemd to have started it; throws an `UpdateError` when it cannot.
  restartUnit(unit: string): Promise<void>;
  /// How `unit` is, in a line: its state, last exit and restarts, and its last log lines.
  describeUnit(unit: string): Promise<string>;
}

/// The `chain()` of an error `runCommand` threw.
function chainOf(error: unknown): string {
  if (error instanceof UpdateError) return error.chain();
  return error instanceof Error ? error.message : String(error);
}

/// The real systemd.
export class Systemd implements Units {
  async restartUnit(unit: string): Promise<void> {
    await runCommand("systemctl", ["restart", unit], 300);
  }

  async describeUnit(unit: string): Promise<string> {
    let state: string;
    try {
      state = await runCommand(
        "systemctl",
        ["show", unit, "--property=ActiveState,SubState,Result,ExecMainStatus,NRestarts"],
        30,
      );
    } catch (error) {
      state = chainOf(error);
    }
    let log: string;
    try {
      log = await runCommand("journalctl", ["--unit", unit, "--lines", "8", "--no-pager", "--output", "cat"], 30);
    } catch {
      log = "";
    }
    return describeText(state, log);
  }
}

/// `active/running, exit 0, restarted 2 times; last log: …`.
export function describeText(show: string, log: string): string {
  const field = (key: string): string => {
    for (const line of show.split(/\r?\n/)) {
      if (line.startsWith(key) && line.slice(key.length).startsWith("=")) return line.slice(key.length + 1);
    }
    return "";
  };
  let text = `${field("ActiveState")}/${field("SubState")}, result ${field("Result")}, exit status ${field(
    "ExecMainStatus",
  )}, restarted ${field("NRestarts")} times`;
  const last = log.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (last.length > 0) text = `${text}; last log: ${last.join(" | ")}`;
  return text;
}
