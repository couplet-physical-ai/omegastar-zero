//! The update job: one JSON file in the server's data directory, written by the daemon that downloads the release
//! and by the update unit that switches, restarts and checks, read by both and by the daemon that comes up after.
//!
//! The file is shared with the Rust build (v0.2.5 and older): a v0.2.5 daemon writes it before it starts a v0.3.0
//! update, and a rolled-back v0.2.5 daemon reads what this build wrote. So the property names, their order, `null`
//! for an absent value and the timestamps are exactly what serde wrote.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, format, join, parse } from "node:path";

import { z } from "zod";

import {
  bool,
  datetime,
  deserializeJson,
  nowTimestamp,
  pathBuf,
  serde,
  string,
  u64,
} from "../../core/index.ts";
import { UpdateError } from "./errors.ts";

/// The job file under the server's data directory.
export const JOB_FILE = "update/job.json";
/// How long the new daemon gets to answer as the new version, by default.
export const HEALTH_SECS = 120;

/// Where an update stands, in the order Rust declares them.
export const PHASES = [
  /// Asking for the latest release.
  "checking",
  /// Fetching the archive.
  "downloading",
  /// Comparing it with `SHA256SUMS`.
  "verifying",
  /// Unpacking it next to the running release and trying the new `omzero`.
  "unpacking",
  /// Switching to the new release and restarting the daemon.
  "restarting",
  /// Waiting for the new daemon to answer as the new version.
  "health_check",
  /// The new daemon did not come up: back to the release before.
  "rolling_back",
  /// Finished; see [`Outcome`].
  "finished",
] as const;
/// Where an update stands.
export type Phase = (typeof PHASES)[number];

/// How an update ended, in the order Rust declares them.
export const OUTCOMES = [
  /// The new release runs.
  "done",
  /// The new release did not come up; the one before runs again. `reason` says why.
  "rolled_back",
  /// It stopped before the switch (download, checksum, unpacking), or the rollback did not come up either.
  "failed",
] as const;
/// How an update ended.
export type Outcome = (typeof OUTCOMES)[number];

/// One release of the switch.
export interface Side {
  version: string;
  /// Its directory under `versions/`.
  dir: string;
}

/// Who asked for the update, as the audit log records it.
export interface Requester {
  /// `user`, `api_key`, `local_root`, or `system` for an automatic install.
  kind: string;
  person: string | null;
}

/// The fields of a job, to make one with `new Job({ … })` as Rust wrote `Job { … }`.
/// The `Option` fields may be left out or `undefined`.
/// They are kept and written as `null`.
export interface JobFields {
  id: string;
  from: Side;
  to: Side;
  /// What `previous` pointed at before the switch, put back on a rollback.
  previous?: string | null | undefined;
  /// The layout's root.
  root: string;
  /// The daemon's systemd unit.
  unit: string;
  /// The daemon's loopback URL, `https://127.0.0.1:<port>`.
  base: string;
  /// Its pinned certificate's SHA-256.
  fingerprint: string;
  requester: Requester;
  /// RFC 3339, as chrono writes it (`nowTimestamp()`).
  started_at: string;
  phase: Phase;
  /// What the phase is doing, or why it ended as it did.
  detail: string;
  outcome?: Outcome | null | undefined;
  finished_at?: string | null | undefined;
  /// How long the new daemon gets to answer.
  health_secs: number;
  /// Whether a daemon wrote the outcome to the audit log.
  recorded?: boolean | undefined;
}

// The derived `Deserialize` of the job's types, as core serde schemas (serde_json's texts and positions).
// `DateTime<Utc>` is core's `datetime()`: chrono's relaxed RFC 3339, written back in UTC with nanoseconds and a leap
// second kept.

const SIDE = serde(z.object({ version: string(), dir: pathBuf() }), { name: "Side" });

const REQUESTER = serde(z.object({ kind: string(), person: string().nullish() }), { name: "Requester" }).transform(
  (r): Requester => ({ kind: r.kind, person: r.person ?? null }),
);

/// `#[derive(Deserialize)] struct Job`, as `serde_json::from_slice` reads it.
const JOB = serde(
  z.object({
    id: string(),
    from: SIDE,
    to: SIDE,
    previous: pathBuf().nullish(),
    root: pathBuf(),
    unit: string(),
    base: string(),
    fingerprint: string(),
    requester: REQUESTER,
    started_at: datetime(),
    phase: serde(z.enum(PHASES), { name: "Phase" }),
    detail: string(),
    outcome: serde(z.enum(OUTCOMES), { name: "Outcome" }).nullish(),
    finished_at: datetime().nullish(),
    health_secs: u64(),
    recorded: serde(bool(), { default: true }),
  }),
  { name: "Job" },
);

export class Job {
  id: string;
  from: Side;
  to: Side;
  /// What `previous` pointed at before the switch, put back on a rollback.
  previous: string | null;
  /// The layout's root.
  root: string;
  /// The daemon's systemd unit.
  unit: string;
  /// The daemon's loopback URL, `https://127.0.0.1:<port>`.
  base: string;
  /// Its pinned certificate's SHA-256.
  fingerprint: string;
  requester: Requester;
  started_at: string;
  phase: Phase;
  /// What the phase is doing, or why it ended as it did.
  detail: string;
  outcome: Outcome | null;
  finished_at: string | null;
  /// How long the new daemon gets to answer.
  health_secs: number;
  /// Whether a daemon wrote the outcome to the audit log.
  recorded: boolean;

  constructor(fields: JobFields) {
    this.id = fields.id;
    this.from = { version: fields.from.version, dir: fields.from.dir };
    this.to = { version: fields.to.version, dir: fields.to.dir };
    this.previous = fields.previous ?? null;
    this.root = fields.root;
    this.unit = fields.unit;
    this.base = fields.base;
    this.fingerprint = fields.fingerprint;
    this.requester = { kind: fields.requester.kind, person: fields.requester.person ?? null };
    this.started_at = fields.started_at;
    this.phase = fields.phase;
    this.detail = fields.detail;
    this.outcome = fields.outcome ?? null;
    this.finished_at = fields.finished_at ?? null;
    this.health_secs = fields.health_secs;
    this.recorded = fields.recorded ?? false;
  }

  /// The job file of the server with `dataDir`.
  static path(dataDir: string): string {
    return join(dataDir, JOB_FILE);
  }

  /// The job at `path`; `undefined` when there is none.
  static load(path: string): Job | undefined {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(path);
    } catch (source) {
      if ((source as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new UpdateError({ kind: "Io", path, source });
    }
    try {
      return new Job(deserializeJson(bytes, JOB, { paths: false }));
    } catch (source) {
      throw new UpdateError({ kind: "Json", what: path, source });
    }
  }

  /// The job as serde writes it: the Rust field order, `null` for `None`.
  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      from: { version: this.from.version, dir: this.from.dir },
      to: { version: this.to.version, dir: this.to.dir },
      previous: this.previous ?? null,
      root: this.root,
      unit: this.unit,
      base: this.base,
      fingerprint: this.fingerprint,
      requester: { kind: this.requester.kind, person: this.requester.person ?? null },
      started_at: this.started_at,
      phase: this.phase,
      detail: this.detail,
      outcome: this.outcome ?? null,
      finished_at: this.finished_at ?? null,
      health_secs: this.health_secs,
      recorded: this.recorded,
    };
  }

  /// A copy, as Rust's `Clone`.
  clone(): Job {
    return new Job(this);
  }

  /// Writes the job to `path` in one step, readable by root only.
  save(path: string): void {
    const dir = dirname(path);
    try {
      mkdirSync(dir, { recursive: true });
    } catch (source) {
      throw new UpdateError({ kind: "Io", path: dir, source });
    }
    const bytes = JSON.stringify(this.toJSON(), null, 2);
    const partial = format({ dir: parse(path).dir, name: parse(path).name, ext: `.json.${process.pid}` });
    try {
      writeFileSync(partial, bytes);
    } catch (source) {
      throw new UpdateError({ kind: "Io", path: partial, source });
    }
    try {
      chmodSync(partial, 0o600);
    } catch (source) {
      throw new UpdateError({ kind: "Io", path: partial, source });
    }
    try {
      renameSync(partial, path);
    } catch (source) {
      throw new UpdateError({ kind: "Io", path, source });
    }
  }

  /// Moves to `phase` saying `detail`.
  enter(phase: Phase, detail: string): void {
    this.phase = phase;
    this.detail = detail;
  }

  /// Ends the job with `outcome`, saying why.
  end(outcome: Outcome, detail: string): void {
    this.phase = "finished";
    this.outcome = outcome;
    this.detail = detail;
    this.finished_at = nowTimestamp();
  }

  /// Whether the switch is under way: the daemon may be down.
  inFlight(): boolean {
    return this.outcome === null || this.outcome === undefined;
  }
}
