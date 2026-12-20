//! The background side of updates.
//! It checks for a release every few hours and tells the admins once per new version.
//! It installs one in the maintenance window when they asked for that.
//! After a restart, it writes how the last update ended to the audit log.

import {
  type AppState,
  logger,
  nowTimestamp,
  timestampFromNanos,
  timestampNanos,
} from "../../../core/index.ts";
import { CURRENT } from "../../../lib/update/errors.ts";
import { endOrphan } from "../../../lib/update/finish.ts";
import { Job } from "../../../lib/update/job.ts";
import { Layout } from "../../../lib/update/layout.ts";
import { type HttpFetch, Judgement, latest, type Release, Source } from "../../../lib/update/release.ts";
import { unitBusy, updateUnit } from "../../../lib/update/systemd.ts";
import { Version } from "../../../lib/update/version.ts";
import type { Setup } from "../machine.ts";
import { install, Machine, start } from "./apply.ts";
import {
  audit,
  type Checked,
  chainOf,
  err,
  loadChecked,
  loadSettings,
  NaiveTime,
  notice,
  ok,
  parseWindow,
  type Result,
  saveChecked,
  system,
  tellAdmins,
  type UpdateSettings,
} from "./store.ts";

const log = logger("omz_setup::update::schedule");

/// How often the schedule looks at the clock.
const TICK_MS = 60_000;
/// How often the start-up looks at the job file while the update unit is still checking.
const JOB_POLL_MS = 2_000;
/// How long a maintenance window lasts, in nanoseconds (one hour).
const WINDOW_NS = 3_600_000_000_000;
/// One day in nanoseconds.
const DAY_NS = 86_400_000_000_000;
/// One hour in nanoseconds.
const HOUR_NS = 3_600_000_000_000n;

/// Where this server takes its releases from: `OMZ_RELEASE_BASE`, `OMZ_RELEASE_API` or GitHub.
export function source(): Source {
  return Source.fromEnv((name: string) => process.env[name]);
}

/// How `release` stands for this server.
export function judge(release: Release): Result<Judgement> {
  let current: Version;
  try {
    current = Version.parse(CURRENT);
  } catch (error) {
    return err(chainOf(error));
  }
  try {
    return ok(Judgement.of(current, release));
  } catch (error) {
    return err(chainOf(error));
  }
}

/// The server's HTTP client as the release functions take it (`app.http()`).
function http(app: AppState): HttpFetch {
  return (url, init) => app.http().fetch(url, init);
}

/// Asks the source for the latest release, saves what it found and tells the admins about a new version once.
export async function check(app: AppState): Promise<Checked> {
  const checked = await loadChecked(app);
  const from = source();
  checked.source = from.describe();
  try {
    const release = await latest(http(app), from);
    checked.release = release;
    checked.error = null;
  } catch (error) {
    const why = chainOf(error);
    log.warn("cannot check for a new release", { error: why });
    checked.error = why;
  }
  checked.at = nowTimestamp();
  const found = news(checked);
  if (found !== undefined) {
    const [release, judgement] = found;
    const version = release.version;
    const [title, body] = announcement(version, judgement);
    await tellAdmins(app, notice(title, body, version));
    checked.notified = version;
  }
  await saveChecked(app, checked);
  return checked;
}

/// The release the admins have not heard about yet, when it is newer.
export function news(checked: Checked): [Release, Judgement] | undefined {
  const release = checked.release;
  if (release === null) {
    return undefined;
  }
  if (checked.notified === release.version) {
    return undefined;
  }
  const judged = judge(release);
  if (!judged.ok) {
    return undefined;
  }
  switch (judged.value.verdict) {
    case "up_to_date":
      return undefined;
    case "newer":
    case "manual":
      return [release, judged.value];
  }
}

export function announcement(version: string, judgement: Judgement): [string, string] {
  const title = `Omegastar Zero ${version} is available`;
  const body =
    judgement.verdict === "manual"
      ? `This server runs ${CURRENT}. ${judgement.reason}.`
      : `This server runs ${CURRENT}. Update it from Settings, Server, Updates.`;
  return [title, body];
}

/// Whether a scheduled check is due: never checked, or the last one `hours` ago or more.
export function due(at: string | null | undefined, hours: number, now: string): boolean {
  if (at === null || at === undefined) {
    return true;
  }
  return timestampNanos(now) - timestampNanos(at) >= BigInt(hours) * HOUR_NS;
}

/// When the next scheduled check runs.
export function nextCheck(settings: UpdateSettings, at: string | null | undefined): string | null {
  if (!settings.check) {
    return null;
  }
  const after =
    at === null || at === undefined
      ? nowTimestamp()
      : timestampFromNanos(timestampNanos(at) + BigInt(settings.check_every_hours) * HOUR_NS);
  const now = nowTimestamp();
  // `Ord::max` answers the second value when both are equal.
  return timestampNanos(after) > timestampNanos(now) ? after : now;
}

/// Whether `time` falls in the hour that starts at `window`, across midnight too.
export function inWindow(time: NaiveTime, window: NaiveTime): boolean {
  let since = time.sinceMidnight() - window.sinceMidnight();
  if (since < 0) {
    since += DAY_NS;
  }
  return since < WINDOW_NS;
}

/// chrono's `NaiveDate` Display of the local day of `date`: `2026-12-20`.
export function localDay(date: Date): string {
  const year = date.getFullYear();
  const yearText =
    year >= 0 && year <= 9999 ? String(year).padStart(4, "0") : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(4, "0")}`;
  return `${yearText}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/// The release to install on its own now: automatic installs on, in the window, newer and allowed.
/// Each version is tried once per local day. `now` is the server's local time (`DateTime<Local>`).
export function automatic(settings: UpdateSettings, checked: Checked, now: Date): Release | undefined {
  const window = parseWindow(settings.window);
  if (window === undefined) {
    return undefined;
  }
  if (!settings.auto_install || !inWindow(NaiveTime.ofLocal(now), window)) {
    return undefined;
  }
  const release = checked.release;
  if (release === null) {
    return undefined;
  }
  const today = localDay(now);
  const tried = checked.auto_tried;
  if (tried !== null && tried[0] === release.version && tried[1] === today) {
    return undefined;
  }
  const judged = judge(release);
  if (!judged.ok) {
    return undefined;
  }
  return judged.value.verdict === "newer" ? structuredClone(release) : undefined;
}

/// Runs for the life of the daemon once the server is set up.
export async function run(setup: Setup): Promise<void> {
  await recordOutcome(setup.app());
  let stoppedTicks = 0;
  for (;;) {
    await Bun.sleep(TICK_MS);
    if (setup.app().mode() !== "ready") {
      continue;
    }
    try {
      stoppedTicks = await abandoned(setup.app(), stoppedTicks);
      await tick(setup);
    } catch (error) {
      log.warn("the update schedule failed this time", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function tick(setup: Setup): Promise<void> {
  const app = setup.app();
  const settings = await loadSettings(app);
  let checked = await loadChecked(app);
  if (settings.check && due(checked.at, settings.check_every_hours, nowTimestamp())) {
    checked = await check(app);
  }
  const release = automatic(settings, checked, new Date());
  if (release !== undefined) {
    await installNow(setup, checked, release);
  }
}

/// Installs `release` in the maintenance window, once a night.
async function installNow(setup: Setup, checked: Checked, release: Release): Promise<void> {
  checked.auto_tried = [release.version, localDay(new Date())];
  await saveChecked(setup.app(), checked);
  begin(setup, release);
}

function begin(setup: Setup, release: Release): void {
  const found = install(Machine.this());
  if (found.ok) {
    start(setup, found.value, release, system());
  } else {
    log.warn("cannot install the update automatically", { why: found.error });
  }
}

/// Looks in a row that find the update unit stopped before its job counts as abandoned.
const ORPHAN_LOOKS = 2;

/// A job left in flight while this daemon kept running: the update unit was killed before it restarted the daemon.
/// Two ticks in a row that find the unit stopped hand the job to `recordOutcome`, which ends and records it.
/// Answers how many ticks in a row found it so; a minute between ticks covers a start systemd has not begun yet.
export async function abandoned(app: AppState, stoppedTicks: number): Promise<number> {
  const job = unrecorded(Job.path(app.config().dataDir));
  if (job === undefined || !job.inFlight() || (await unitBusy(updateUnit(job.unit)))) return 0;
  if (stoppedTicks + 1 < ORPHAN_LOOKS) return stoppedTicks + 1;
  await recordOutcome(app);
  return 0;
}

/// After a restart: waits for the update unit to finish the job, then writes how it ended to the audit log and tells
/// the admins, once. The unit may have stopped without ending the job: it was killed, or the machine restarted
/// during the update. Such a job would hold `apply` at `update_running` for ever, so it is ended here (`endOrphan`).
export async function recordOutcome(app: AppState): Promise<void> {
  const path = Job.path(app.config().dataDir);
  let stopped = 0;
  for (;;) {
    const job = unrecorded(path);
    if (job === undefined) {
      return;
    }
    if (app.dbIfAttached() === undefined) {
      return;
    }
    if (job.inFlight()) {
      stopped = (await unitBusy(updateUnit(job.unit))) ? 0 : stopped + 1;
      if (stopped >= ORPHAN_LOOKS) {
        try {
          const ended = await endOrphan(job, new Layout(job.root), path, CURRENT);
          log.warn("the update unit stopped before the update ended", { outcome: ended.outcome, detail: ended.detail });
        } catch (error) {
          log.warn("cannot end the abandoned update", { error: chainOf(error) });
          return;
        }
        continue;
      }
      await Bun.sleep(JOB_POLL_MS);
      continue;
    }
    await mark(app, job, path);
    return;
  }
}

/// The job whose outcome is not in the audit log yet.
function unrecorded(path: string): Job | undefined {
  try {
    const job = Job.load(path);
    return job !== undefined && !job.recorded ? job : undefined;
  } catch (error) {
    log.warn("cannot read the update job", { error: chainOf(error) });
    return undefined;
  }
}

/// Writes the outcome to the audit log, tells the admins and marks the job recorded.
async function mark(app: AppState, job: Job, path: string): Promise<void> {
  await tell(app, job);
  job.recorded = true;
  try {
    job.save(path);
  } catch (error) {
    log.warn("cannot mark the update as recorded", { error: chainOf(error) });
  }
}

async function tell(app: AppState, job: Job): Promise<void> {
  let action: string;
  let title: string;
  switch (job.outcome) {
    case "done":
      action = "server.update.done";
      title = `Omegastar Zero ${job.to.version} is running`;
      break;
    case "rolled_back":
      action = "server.update.rolled_back";
      title = `The update to ${job.to.version} was rolled back`;
      break;
    default:
      action = "server.update.failed";
      title = `The update to ${job.to.version} failed`;
      break;
  }
  const data = { from: job.from.version, job: job.id, reason: job.detail, to: job.to.version };
  await audit(app, job.requester, action, data);
  await tellAdmins(app, notice(title, job.detail, job.to.version));
}
