//! The update unit's work: switch `current` to the downloaded release, restart the daemon, wait for it to answer as
//! the new version and, when it does not, switch back, restart again and record why.

import {
  logger,
} from "../../core/index.ts";
import { UpdateError } from "./errors.ts";
import { Job } from "./job.ts";
import { Layout } from "./layout.ts";
import type { Units } from "./systemd.ts";

const log = logger("omz_update::finish");

/// What the daemon's health check said.
export type Health =
  /// It answered, as this version.
  | { kind: "answered"; version: string }
  /// It did not answer; `why` says what happened instead.
  | { kind: "silent"; why: string };

/// Asks the daemon how it is, so tests can stand in for it.
export interface Probe {
  health(): Promise<Health>;
}

/// `UpdateError::chain`, for whatever a step threw.
function chainOf(error: unknown): string {
  if (error instanceof UpdateError) return error.chain();
  return error instanceof Error ? error.message : String(error);
}

/// Ends the job as done and removes the releases older than the previous one.
async function finishDone(job: Job, layout: Layout, path: string): Promise<Job> {
  job.end("done", `${job.unit} runs ${job.to.version}`);
  job.save(path);
  log.info("the update is done", { version: job.to.version });
  await pruneOld(layout);
  return job;
}

/// Removes old releases; a failure only costs disk space.
async function pruneOld(layout: Layout): Promise<void> {
  try {
    await layout.pruneReleases();
  } catch (error) {
    log.warn("cannot remove old releases", { error: chainOf(error) });
  }
}

/// Ends a job whose update unit stopped before it wrote how the update ended: it was killed, or the machine went down.
/// The daemon that finds the job calls this with the version it runs (`running`).
/// When the new release runs, the switch and the restart happened, so the update is done.
/// Otherwise the update failed and can be applied again.
/// Either way `current` and `previous` are pointed at the releases as they run.
/// The links, the web app and `omzero` then match the daemon.
export async function endOrphan(job: Job, layout: Layout, path: string, running: string): Promise<Job> {
  if (running === job.to.version) {
    if (layout.currentDir() !== job.to.dir) layout.switch(job.to.dir);
    job.end("done", `${job.unit} runs ${job.to.version}; the update unit stopped before it said so`);
    job.save(path);
    await pruneOld(layout);
    return job;
  }
  if (layout.currentDir() !== job.from.dir) {
    layout.pointCurrent(job.from.dir);
    if (job.previous !== null) layout.pointPrevious(job.previous);
  }
  job.end(
    "failed",
    `the update unit stopped before ${job.to.version} ran; ${job.unit} runs ${running}, so the update can be applied again`,
  );
  job.save(path);
  return job;
}

/// Answers in a row the new daemon must give, `poll` apart, to count as up.
const STEADY = 2;

/// The fields of a [`Finisher`], as Rust wrote `Finisher { units, probe, poll }`.
export interface FinisherFields<U extends Units, P extends Probe> {
  units: U;
  probe: P;
  /// How long to wait between two looks, in milliseconds.
  pollMs: number;
}

/// Does the update unit's work with `units` and `probe`, looking every `pollMs`.
export class Finisher<U extends Units = Units, P extends Probe = Probe> {
  units: U;
  probe: P;
  pollMs: number;

  constructor(fields: FinisherFields<U, P>) {
    this.units = fields.units;
    this.probe = fields.probe;
    this.pollMs = fields.pollMs;
  }

  /// Finishes the job at `path` and answers it as it ended. A job that has an outcome stays as it is.
  async run(path: string): Promise<Job> {
    const job = Job.load(path);
    if (job === undefined) throw new UpdateError({ kind: "NoJob", path });
    if (!job.inFlight()) return job;
    const layout = new Layout(job.root);
    const failure = await this.switchAndWait(job, layout, path);
    if (failure === undefined) return await finishDone(job, layout, path);
    return this.rollBack(job, layout, path, failure);
  }

  /// Switches to the new release, restarts and waits for it; answers why it did not come up.
  private async switchAndWait(job: Job, layout: Layout, path: string): Promise<string | undefined> {
    job.enter("restarting", `switching to ${job.to.version} and restarting ${job.unit}`);
    job.save(path);
    try {
      layout.switch(job.to.dir);
      await this.units.restartUnit(job.unit);
    } catch (error) {
      return `${job.unit} did not restart: ${chainOf(error)}`;
    }
    job.enter(
      "health_check",
      `waiting up to ${job.health_secs} s for ${job.unit} to answer as ${job.to.version}`,
    );
    job.save(path);
    return this.wait(job.to.version, job.health_secs);
  }

  private async rollBack(job: Job, layout: Layout, path: string, failure: string): Promise<Job> {
    const why = `${failure}; the service was ${await this.units.describeUnit(job.unit)}`;
    log.warn("the new release did not come up; rolling back", { why });
    job.enter("rolling_back", `${why}; going back to ${job.from.version}`);
    job.save(path);
    const again = await this.back(job, layout);
    if (again === undefined) {
      job.end("rolled_back", why);
    } else {
      job.end("failed", `${why}; going back to ${job.from.version} failed too: ${again}`);
    }
    job.save(path);
    return job;
  }

  /// Points `current` at the release before, restores `previous`, restarts and waits for that release.
  /// Answers why it did not come back, or `undefined` when it did.
  private async back(job: Job, layout: Layout): Promise<string | undefined> {
    try {
      layout.pointCurrent(job.from.dir);
      if (job.previous !== null && job.previous !== undefined) {
        layout.pointPrevious(job.previous);
      }
      await this.units.restartUnit(job.unit);
    } catch (error) {
      return chainOf(error);
    }
    return this.wait(job.from.version, job.health_secs);
  }

  private async wait(version: string, secs: number): Promise<string | undefined> {
    return waitForVersion(this.probe, version, secs, this.pollMs);
  }
}

/// Waits until `probe` answers as `version` [`STEADY`] times in a row, at most `secs` seconds, looking every `pollMs`.
/// Answers why it did not, or `undefined` when it did. The installer run as an upgrade calls it too.
export async function waitForVersion(
  probe: Probe,
  version: string,
  secs: number,
  pollMs: number,
): Promise<string | undefined> {
  const deadline = performance.now() + secs * 1000;
  let last = "no answer";
  let steady = 0;
  for (;;) {
    const health = await probe.health();
    if (health.kind === "answered" && health.version === version) {
      steady += 1;
    } else if (health.kind === "answered") {
      steady = 0;
      last = `it answered as ${health.version}`;
    } else {
      steady = 0;
      last = health.why;
    }
    if (steady >= STEADY) return undefined;
    if (performance.now() >= deadline) {
      return `it did not answer as ${version} within ${secs} s (last: ${last})`;
    }
    await Bun.sleep(pollMs);
  }
}
