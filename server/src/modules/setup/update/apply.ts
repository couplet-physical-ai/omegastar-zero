//! Installing a release: download it and `SHA256SUMS`, check the archive, unpack it next to the running release, try
//! its `omzero`, write the job and start the update unit, which switches, restarts and checks.

import { existsSync, statSync } from "node:fs";
import { mkdir, rm, unlink } from "node:fs/promises";
import { join, relative } from "node:path";

import {
  type AppState,
  type Config,
  dbg,
  logger,
  newId,
  nowTimestamp,
  timestampNanos,
} from "../../../core/index.ts";
import { CURRENT, UpdateError } from "../../../lib/update/errors.ts";
import { HEALTH_SECS, Job, type Outcome, type Phase, type Requester } from "../../../lib/update/job.ts";
import { BIN_LINK, Layout, type Loose, TUI, TUI_LINK, WEB } from "../../../lib/update/layout.ts";
import { assetUrl, download, fetch, type HttpFetch, type Progress, type Release } from "../../../lib/update/release.ts";
import * as sums from "../../../lib/update/sums.ts";
import {
  listenDropIn,
  loadListenStore,
  ownUnit,
  reloadUnits,
  startUpdateUnit,
  updateUnit,
  writeListenDropIn,
  markListenStore,
  ownReleaseDir,
  writeUpdateUnit,
} from "../../../lib/update/systemd.ts";
import { BINARY, unpackArchive } from "../../../lib/update/unpack.ts";
import type { Setup } from "../machine.ts";
import { audit, chainOf, err, notice, ok, type Result, tellAdmins } from "./store.ts";

const log = logger("omz_setup::update::apply");

/// How long the new daemon gets to answer as the new version, from `OMZ_UPDATE_HEALTH_SECS`, 10 s to 30 min.
export const HEALTH_ENV = "OMZ_UPDATE_HEALTH_SECS";

/// How long the new `omzero version` may take.
const TRY_MS = 30_000;

/// An update as the API shows it.
/// The serde shape: every field written, `null` for `None`, in this order.
export interface RunView {
  id: string;
  phase: Phase;
  from: string;
  to: string;
  /// Whole percent of the download, while downloading and the size is known.
  progress: number | null;
  /// What the phase does, or why the update ended as it did.
  detail: string;
  started_at: string;
  finished_at: string | null;
  /// Set once it ended.
  outcome: Outcome | null;
}

export const RunView = {
  ofJob(job: Job): RunView {
    return {
      id: job.id,
      phase: job.phase,
      from: job.from.version,
      to: job.to.version,
      progress: null,
      detail: job.detail,
      started_at: job.started_at,
      finished_at: job.finished_at,
      outcome: job.outcome,
    };
  },
};

/// The update running or last run in this process, before the switch; the job file has the rest.
let RUN: RunView | undefined;

function set(change: (run: RunView) => void): void {
  if (RUN !== undefined) {
    change(RUN);
  }
}

function enter(phase: Phase, detail: string): void {
  set((view) => {
    view.phase = phase;
    view.detail = detail;
    view.progress = null;
  });
}

/// The job at the job file's path, `undefined` when there is none or it cannot be read (`.ok().flatten()`).
function loadJob(config: Config): Job | undefined {
  try {
    return Job.load(Job.path(config.dataDir));
  } catch {
    return undefined;
  }
}

/// The update to show: the one in this process when it is newer than the job file's, else the job's.
export function currentRun(config: Config): RunView | undefined {
  const loaded = loadJob(config);
  const job = loaded === undefined ? undefined : RunView.ofJob(loaded);
  const here = RUN === undefined ? undefined : { ...RUN };
  if (here !== undefined && job !== undefined) {
    // chrono compares to the nanosecond; a Rust-written job carries nine fraction digits.
    return timestampNanos(job.started_at) >= timestampNanos(here.started_at) ? job : here;
  }
  if (here !== undefined) {
    return here;
  }
  return job;
}

/// Whether an update runs: in this process, or the job file's switch is under way.
export function running(config: Config): boolean {
  const shown = currentRun(config);
  return shown !== undefined && shown.outcome === null;
}

/// Whether the job file's switch is under way.
function switching(config: Config): boolean {
  const job = loadJob(config);
  return job !== undefined && job.inFlight();
}

/// Removes what a download left, saying so when it cannot.
async function clearStaging(staging: string): Promise<void> {
  try {
    await rm(staging, { recursive: true, force: true });
  } catch (error) {
    log.warn("cannot remove the download", { error, dir: staging });
  }
}

/// How this server is installed, as far as updating it goes.
export interface Install {
  layout: Layout;
  /// The daemon's systemd unit.
  unit: string;
  /// Installed before releases had versioned directories: the first update lays the running one out first.
  legacy: boolean;
}

/// `env::current_exe()`: the real path of the running executable (a Bun-compiled binary reports it resolved).
function currentExe(): string {
  return process.execPath;
}

/// What [`install`] looks at, so tests can describe a machine.
export interface Machine {
  root: boolean;
  unit: string | undefined;
  exe: string | undefined;
}

export const Machine = {
  this(): Machine {
    let root = false;
    try {
      root = statSync("/proc/self").uid === 0;
    } catch {
      root = false;
    }
    let exe: string | undefined;
    try {
      exe = currentExe();
    } catch {
      exe = undefined;
    }
    return { root, unit: ownUnit(), exe };
  },
};

/// How this server can update itself, or why it cannot.
export function install(machine: Machine): Result<Install> {
  const unit = machine.unit;
  if (unit === undefined) {
    return err("the server does not run as a systemd service; update it with the installer");
  }
  if (!machine.root) {
    return err("the server does not run as root, so it cannot replace its own files");
  }
  const exe = machine.exe;
  if (exe === undefined) {
    return err("the server cannot tell where its executable is");
  }
  const layout = Layout.ofExe(exe);
  if (layout !== undefined) {
    return ok({ layout, unit, legacy: false });
  }
  if (relative(exe, BIN_LINK) === "") {
    return ok({ layout: Layout.standard(), unit, legacy: true });
  }
  return err(`the server runs from ${exe}, not from a release the installer put in place`);
}

const U64_MAX = 18_446_744_073_709_551_615n;

/// Seconds the new daemon gets to answer, from [`HEALTH_ENV`].
export function healthSecs(): number {
  const value = process.env[HEALTH_ENV];
  if (value === undefined) {
    return HEALTH_SECS;
  }
  // `str::parse::<u64>()`: an optional `+`, then ASCII digits that fit.
  const text = value.trim();
  if (!/^\+?[0-9]+$/.test(text)) {
    return HEALTH_SECS;
  }
  const secs = BigInt(text);
  if (secs > U64_MAX) {
    return HEALTH_SECS;
  }
  return Number(secs < 10n ? 10n : secs > 1800n ? 1800n : secs);
}

/// Starts the update to `release` in the background; false when one already runs.
export function start(setup: Setup, how: Install, release: Release, who: Requester): boolean {
  if (switching(setup.app().config())) {
    return false;
  }
  // An update of this process runs until its job, written at the handover, says how it ended.
  if (running(setup.app().config())) {
    return false;
  }
  RUN = {
    id: newId(),
    phase: "downloading",
    from: CURRENT,
    to: release.version,
    progress: null,
    detail: `downloading ${release.version}`,
    started_at: nowTimestamp(),
    finished_at: null,
    outcome: null,
  };
  void background(setup, how, release, who).catch((error: unknown) => {
    log.error("the update task failed", { error: chainOf(error) });
  });
  return true;
}

/// The spawned task of [`start`].
async function background(setup: Setup, how: Install, release: Release, who: Requester): Promise<void> {
  const version = release.version;
  try {
    await run(setup, how, release, who);
  } catch (error) {
    const why = chainOf(error);
    log.warn("the update failed before the switch", { why, version: dbg(version) });
    set((current) => {
      current.phase = "finished";
      current.outcome = "failed";
      current.detail = why;
      current.finished_at = nowTimestamp();
    });
    const data = { from: CURRENT, reason: why, to: version };
    await audit(setup.app(), who, "server.update.failed", data);
    const title = `The update to ${version} failed`;
    await tellAdmins(setup.app(), notice(title, why, version));
  }
}

async function run(setup: Setup, how: Install, release: Release, who: Requester): Promise<void> {
  const app = setup.app();
  const layout = how.layout;
  const id = RUN === undefined ? newId() : RUN.id;
  const staging = join(layout.staging(), id);
  let unpacked: string;
  try {
    unpacked = await fetchRelease(app, staging, release);
  } catch (error) {
    await clearStaging(staging);
    throw error;
  }
  const from = await runningDir(app.config(), how);
  const to = await layout.adoptRelease(unpacked, release.version);
  await clearStaging(staging);
  const job = new Job({
    id,
    from: { version: CURRENT, dir: from },
    to: { version: release.version, dir: to },
    previous: layout.previousDir() ?? null,
    root: layout.root,
    unit: how.unit,
    base: `https://127.0.0.1:${app.config().listen.port}`,
    fingerprint: setup.tls().fingerprint(),
    requester: { kind: who.kind, person: who.person },
    started_at: nowTimestamp(),
    phase: "restarting",
    detail: `switching to ${release.version} and restarting ${how.unit}`,
    outcome: null,
    finished_at: null,
    health_secs: healthSecs(),
    recorded: false,
  });
  await handOver(app, how, job);
}

/// Writes the job, makes sure the update unit is there and starts it.
async function handOver(app: AppState, how: Install, job: Job): Promise<void> {
  const path = Job.path(app.config().dataDir);
  job.save(path);
  const bin = join(how.layout.current(), BINARY);
  if (writeUpdateUnit(how.unit, bin, path)) {
    await reloadUnits();
  }
  const data = { from: job.from.version, to: job.to.version, unit: job.unit };
  await audit(app, job.requester, "server.update.apply", data);
  enter("restarting", job.detail);
  log.info(`handing the update to ${updateUnit(job.unit)}`, { from: job.from.version, to: job.to.version });
  await startUpdateUnit(how.unit);
}

/// Lets systemd keep the daemon's listening sockets while it restarts.
/// Later restarts and updates then queue connections instead of refusing them.
/// Writes the drop-in when it is missing or different, and reloads systemd.
/// Answers whether the drop-in is in place, so the listeners can store their sockets; a failure is logged.
///
/// Only a root service run from a release the installer laid out gets it, as for self-updates.
/// An install from before versioned directories has no `current` release for the drop-in to look at.
/// It gets the drop-in from its first update on.
export async function adoptListenStore(machine: Machine = Machine.this()): Promise<boolean> {
  const found = install(machine);
  if (!found.ok || found.value.legacy) return false;
  const how = found.value;
  try {
    // A release laid out before the mark existed gets it on its first start as the service.
    const own = ownReleaseDir([how.layout.versions(), how.layout.staging()]);
    if (own !== undefined) markListenStore(own);
    const written = writeListenDropIn(how.unit, join(how.layout.current(), BINARY));
    const store = await loadListenStore(how.unit, written);
    if (store === "unloaded") {
      log.warn("systemd did not load the drop-in that keeps the listening sockets", { drop_in: listenDropIn(how.unit) });
      return false;
    }
    if (store === "reloaded") {
      log.info("systemd keeps the listening sockets across restarts from now on", { drop_in: listenDropIn(how.unit) });
    }
    return true;
  } catch (error) {
    log.warn("cannot write the drop-in that keeps the listening sockets", { error: chainOf(error) });
    return false;
  }
}

/// The running release's directory; an install from before versioned directories is laid out first.
async function runningDir(config: Config, how: Install): Promise<string> {
  const layout = how.layout;
  if (!how.legacy) {
    const dir = layout.currentDir();
    if (dir !== undefined) {
      return dir;
    }
  }
  let exe: string;
  try {
    exe = currentExe();
  } catch (error) {
    throw UpdateError.io(BIN_LINK)(error);
  }
  const tui = TUI_LINK;
  const loose: Loose = { binary: exe, tui, web: config.webDir };
  const dir = await layout.copyInRelease(CURRENT, loose);
  layout.switch(dir);
  await layout.linkToCurrent(BIN_LINK, BINARY);
  if (existsSync(tui)) {
    await layout.linkToCurrent(tui, TUI);
  }
  if (config.webDir !== undefined) {
    await layout.linkToCurrent(config.webDir, WEB);
  }
  log.info("laid the running release out for updates", { dir });
  return dir;
}

/// `String::from_utf8_lossy`.
function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// Downloads, checks and unpacks `release` under `staging`; answers the unpacked directory.
async function fetchRelease(app: AppState, staging: string, release: Release): Promise<string> {
  try {
    await mkdir(staging, { recursive: true });
  } catch (error) {
    throw UpdateError.io(staging)(error);
  }
  const http: HttpFetch = (url, init) => app.http().fetch(url, init);
  const name = sums.archiveName();
  const listed = await fetch(http, assetUrl(release, sums.SUMS));
  const expected = sums.expected(lossy(listed), name);
  const archive = join(staging, name);
  const got = await download(http, assetUrl(release, name), archive, (progress: Progress) => {
    set((view) => {
      view.progress = progress.percent() ?? null;
    });
  });
  enter("verifying", `checking ${name} against SHA256SUMS`);
  if (got !== expected) {
    throw new UpdateError({ kind: "Checksum", name, expected, got });
  }
  enter("unpacking", `unpacking ${release.version} next to ${CURRENT}`);
  const unpacked = join(staging, "release");
  await unpackArchive(archive, unpacked);
  try {
    await unlink(archive);
  } catch (error) {
    throw UpdateError.io(archive)(error);
  }
  await tryBinary(join(unpacked, BINARY), release.version);
  return unpacked;
}

/// Runs `<binary> version` and checks that it says `omzero <version>`: a wrong build fails here, before the switch.
/// The child gets 30 s; then it is killed, as a dropped tokio future stops waiting for it.
export async function tryBinary(binary: string, version: string): Promise<void> {
  const command = `${binary} version`;
  const signal = AbortSignal.timeout(TRY_MS);
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([binary, "version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal,
      killSignal: "SIGKILL",
    });
  } catch (source) {
    throw new UpdateError({ kind: "Io", path: binary, source });
  }
  const output = Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  const late = new Promise<"late">((resolve) => {
    if (signal.aborted) resolve("late");
    signal.addEventListener("abort", () => resolve("late"), { once: true });
  });
  const ran = await Promise.race([output, late]);
  if (ran === "late") {
    child.kill("SIGKILL");
    throw new UpdateError({ kind: "Command", command, output: "no answer within 30 s" });
  }
  const [stdout] = ran;
  const said = lossy(new Uint8Array(stdout)).trim();
  // `ExitStatus::success`: exit code 0, not ended by a signal.
  if (child.exitCode === 0 && child.signalCode === null && said === `omzero ${version}`) {
    return;
  }
  throw new UpdateError({ kind: "WrongBinary", said, expected: version });
}
