//! What the updates keep in the database: the admins' settings, the last check, and the audit entries; and telling
//! the admins.

import { z } from "zod";

import {
  type Actor,
  type AppState,
  bool,
  datetime,
  dbg,
  fromValue,
  jsonParam,
  logger,
  newId,
  OmzError,
  parseUuid,
  serde,
  settings,
  string,
  u8,
} from "../../../core/index.ts";
import type { Requester } from "../../../lib/update/job.ts";
import type { Manifest, Release } from "../../../lib/update/release.ts";
import { Keycloak } from "../../identity/index.ts";
import { Kind, Notification, send } from "../../notify/index.ts";
import { source } from "./schedule.ts";

const log = logger("omz_setup::update::store");

/// The settings' key in `omz.settings`.
const SETTINGS = "server.update.settings";
/// The last check's key in `omz.settings`.
const CHECKED = "server.update.checked";
/// Hours between checks unless an admin says otherwise.
export const DEFAULT_HOURS = 6;
/// The maintenance window's start unless an admin says otherwise.
export const DEFAULT_WINDOW = "03:00";

/// Rust's `Result<T, E>` for functions whose errors are sentences for people (`Result<_, String>`).
/// These functions return errors instead of throwing exceptions.
export type Result<T, E = string> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

/// The text of a failure for logs and people: an error's `chain()` when it has one, else its message.
/// `sqlx::Error`'s Display for a postgres.js failure: `error returned from database: <message>[ at line N]`
/// (`PgDatabaseError` adds the server's source line), else `error communicating with database: …`.
function sqlxDisplay(error: unknown): string {
  if (error instanceof Error && error.name === "PostgresError") {
    const line = /^\d+/.exec(String((error as { line?: unknown }).line ?? ""));
    return `error returned from database: ${error.message}${line ? ` at line ${line[0]}` : ""}`;
  }
  if (error instanceof Error && (error.name === "RowNotFound" || error.name === "PoolTimedOut")) return error.message;
  return `error communicating with database: ${error instanceof Error ? error.message : String(error)}`;
}

export function chainOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "chain" in error && typeof error.chain === "function") {
    return String((error.chain as () => unknown).call(error));
  }
  return error instanceof Error ? error.message : String(error);
}

/// chrono's `NaiveTime`: a time of day, to the nanosecond.
export class NaiveTime {
  constructor(
    readonly hour: number,
    readonly minute: number,
    readonly second: number,
    readonly nano: number,
  ) {}

  /// `NaiveTime::from_hms_opt`: `undefined` when a part is out of range.
  static fromHmsOpt(hour: number, minute: number, second: number): NaiveTime | undefined {
    if (hour < 0 || hour >= 24 || minute < 0 || minute >= 60 || second < 0 || second >= 60) {
      return undefined;
    }
    return new NaiveTime(hour, minute, second, 0);
  }

  /// The local time of day of `date` (`DateTime<Local>::time()`).
  static ofLocal(date: Date): NaiveTime {
    return new NaiveTime(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds() * 1_000_000);
  }

  /// Nanoseconds since midnight.
  sinceMidnight(): number {
    return ((this.hour * 60 + this.minute) * 60 + this.second) * 1_000_000_000 + this.nano;
  }

  /// `format("%H:%M")`.
  formatHm(): string {
    return `${String(this.hour).padStart(2, "0")}:${String(this.minute).padStart(2, "0")}`;
  }
}

/// How the server looks for and installs updates.
/// The serde shape (`#[serde(default)]`): `{check, check_every_hours, auto_install, window}`.
export interface UpdateSettings {
  /// Look for a new release on a schedule.
  check: boolean;
  /// Hours between checks, 1 to 24.
  check_every_hours: number;
  /// Install a new release without asking, in the maintenance window. Off by default.
  auto_install: boolean;
  /// The maintenance window's start, `HH:MM` in the server's local time: automatic installs start within the hour
  /// after it.
  window: string;
}

/// `#[derive(Deserialize)] #[serde(default)] struct UpdateSettings`: a missing field takes `UpdateSettings::default()`'s.
const UpdateSettingsSchema = serde(
  z.object({
    check: bool().default(true),
    check_every_hours: u8().default(DEFAULT_HOURS),
    auto_install: bool().default(false),
    window: string().default(DEFAULT_WINDOW),
  }),
  { name: "UpdateSettings", containerDefault: true },
);

export const UpdateSettings = {
  /// The type `settings::get` reads (`serde_json::from_value::<UpdateSettings>`).
  schema: UpdateSettingsSchema,

  /// `UpdateSettings::default()`.
  default(): UpdateSettings {
    return { check: true, check_every_hours: DEFAULT_HOURS, auto_install: false, window: DEFAULT_WINDOW };
  },

  /// `serde_json::from_value::<UpdateSettings>`.
  fromJson(value: unknown): UpdateSettings {
    return fromValue(UpdateSettingsSchema, value);
  },
};

/// A change to the settings; what is left out stays as it is.
/// `#[serde(default, deny_unknown_fields)]`; `null` reads as left out.
export interface SettingsChange {
  check?: boolean | undefined;
  /// 1 to 24.
  check_every_hours?: number | undefined;
  auto_install?: boolean | undefined;
  /// `HH:MM`, 24-hour, the server's local time.
  window?: string | undefined;
}

/// Request body for `server.update.settings_set`. The struct uses `#[serde(default, deny_unknown_fields)]`.
/// Each field is an `Option`; missing and `null` values are `None`.
/// `check_every_hours` is a `u8`. Floats and 256 fail serde parsing; `apply_to` accepts 1..=24.
/// Field default metadata matches utoipa's documentation for a `#[serde(default)]` struct.
const SettingsChangeSchema = serde(
  z
    .object({
      check: bool().nullish().meta({ default: null }),
      check_every_hours: u8().nullish().describe("1 to 24.").meta({ default: null }),
      auto_install: bool().nullish().meta({ default: null }),
      window: string().nullish().describe("`HH:MM`, 24-hour, the server's local time.").meta({ default: null }),
    })
    .strict(),
  { name: "SettingsChange", default: true },
)
  .describe("A change to the settings; what is left out stays as it is.")
  .transform(
    (read): SettingsChange => ({
      check: read.check ?? undefined,
      check_every_hours: read.check_every_hours ?? undefined,
      auto_install: read.auto_install ?? undefined,
      window: read.window ?? undefined,
    }),
  );

export const SettingsChange = {
  /// The schema the API reads a change with (`Json<SettingsChange>`).
  schema: SettingsChangeSchema,

  /// `SettingsChange::default()`: changes nothing.
  default(): SettingsChange {
    return {};
  },

  /// `serde_json::from_value::<SettingsChange>`; throws on unknown fields and wrong types.
  fromJson(value: unknown): SettingsChange {
    return fromValue(SettingsChangeSchema, value);
  },

  /// `settings` with the fields given here, or the first field that is out of range.
  applyTo(change: SettingsChange, current: UpdateSettings): UpdateSettings {
    const next = { ...current };
    if (change.check !== undefined) {
      next.check = change.check;
    }
    if (change.check_every_hours !== undefined) {
      const hours = change.check_every_hours;
      if (!(hours >= 1 && hours <= 24)) {
        throw OmzError.field(
          "invalid_hours",
          "check_every_hours",
          "Check every 1 to 24 hours, or turn automatic checks off",
        );
      }
      next.check_every_hours = hours;
    }
    if (change.auto_install !== undefined) {
      next.auto_install = change.auto_install;
    }
    if (change.window !== undefined) {
      const time = parseWindow(change.window);
      if (time === undefined) {
        throw OmzError.field("invalid_window", "window", "Give the window's start as HH:MM, such as 03:00");
      }
      next.window = time.formatHm();
    }
    return next;
  },
};

/// Two ASCII digits.
function twoDigits(part: string): boolean {
  return /^[0-9]{2}$/.test(part);
}

/// `HH:MM` as a time of day.
export function parseWindow(text: string): NaiveTime | undefined {
  const trimmed = text.trim();
  const at = trimmed.indexOf(":");
  if (at < 0) {
    return undefined;
  }
  const hours = trimmed.slice(0, at);
  const minutes = trimmed.slice(at + 1);
  if (!twoDigits(hours) || !twoDigits(minutes)) {
    return undefined;
  }
  return NaiveTime.fromHmsOpt(Number(hours), Number(minutes), 0);
}

/// What the last check found.
/// The serde shape (`#[serde(default)]`, every field written, `null` for `None`).
export interface Checked {
  /// When it ran (chrono's RFC 3339 text).
  at: string | null;
  /// The latest release, kept when a later check fails.
  release: Release | null;
  /// Why the last check failed.
  error: string | null;
  /// The newest version the admins were told about.
  notified: string | null;
  /// The version an automatic install last tried, and the local day it tried, so it tries once a night.
  auto_tried: [string, string] | null;
  /// Where the last check looked, as `Source::describe` says it.
  source: string | null;
}

/// `omz_update::Manifest`: `#[serde(default)]` on the container.
const ManifestSchema = serde(
  z.object({ version: string(), min_from: string().nullish(), manual: bool(), notes_url: string().nullish() }),
  { name: "Manifest", containerDefault: true },
).transform(
  (m): Manifest => ({ version: m.version, min_from: m.min_from ?? null, manual: m.manual, notes_url: m.notes_url ?? null }),
);

/// `omz_update::Release`; `assets` is a `BTreeMap`, so its keys come out sorted.
const ReleaseSchema = serde(
  z.object({
    version: string(),
    notes: string(),
    notes_url: string().nullish(),
    published_at: string().nullish(),
    assets: z.record(z.string(), string()),
    base: string().nullish(),
    manifest: ManifestSchema.nullish(),
  }),
  { name: "Release" },
).transform(
  (r): Release => ({
    version: r.version,
    notes: r.notes,
    notes_url: r.notes_url ?? null,
    published_at: r.published_at ?? null,
    assets: r.assets,
    base: r.base ?? null,
    manifest: r.manifest ?? null,
  }),
);

/// `#[derive(Deserialize)] #[serde(default)] struct Checked`.
const CheckedSchema = serde(
  z.object({
    at: datetime().nullish(),
    release: ReleaseSchema.nullish(),
    error: string().nullish(),
    notified: string().nullish(),
    auto_tried: z.tuple([string(), string()]).nullish(),
    source: string().nullish(),
  }),
  { name: "Checked", containerDefault: true },
).transform(
  (c): Checked => ({
    at: c.at ?? null,
    release: c.release ?? null,
    error: c.error ?? null,
    notified: c.notified ?? null,
    auto_tried: c.auto_tried ?? null,
    source: c.source ?? null,
  }),
);

export const Checked = {
  /// `Checked::default()`: nothing checked yet.
  default(): Checked {
    return { at: null, release: null, error: null, notified: null, auto_tried: null, source: null };
  },

  /// The type `settings::get` reads (`serde_json::from_value::<Checked>`).
  schema: CheckedSchema,

  /// `serde_json::from_value::<Checked>`.
  fromJson(value: unknown): Checked {
    return fromValue(CheckedSchema, value);
  },

  /// What the last check found, as long as it looked where releases come from now.
  /// After `OMZ_RELEASE_BASE` or `OMZ_RELEASE_API` changes, an earlier answer says nothing about the new source.
  keptFor(checked: Checked, from: string): Checked {
    if (checked.source === from) {
      return checked;
    }
    return { ...checked, at: null, release: null, error: null, source: null };
  },
};

export async function loadSettings(app: AppState): Promise<UpdateSettings> {
  return (await settings.get(app.db().pool(), SETTINGS, UpdateSettingsSchema)) ?? UpdateSettings.default();
}

export async function saveSettings(app: AppState, value: UpdateSettings): Promise<void> {
  await settings.set(app.db().pool(), SETTINGS, value);
}

export async function loadChecked(app: AppState): Promise<Checked> {
  const checked = (await settings.get(app.db().pool(), CHECKED, CheckedSchema)) ?? Checked.default();
  return Checked.keptFor(checked, source().describe());
}

export async function saveChecked(app: AppState, value: Checked): Promise<void> {
  await settings.set(app.db().pool(), CHECKED, value);
}

/// Who asked, as the update job and the audit log keep it.
export function requester(actor: Actor): Requester {
  return { kind: actor.kind(), person: actor.person() ?? null };
}

/// The server itself, for scheduled checks and automatic installs.
export function system(): Requester {
  return { kind: "system", person: null };
}

/// Appends `action` on the target `server` to the audit log; a failure is logged, never fatal.
export async function audit(app: AppState, who: Requester, action: string, data: unknown): Promise<void> {
  const db = app.dbIfAttached();
  if (db === undefined) {
    return;
  }
  const parsed = who.person === null ? undefined : parseUuid(who.person);
  const person = typeof parsed === "string" ? parsed : null;
  try {
    await db
      .pool()
      .unsafe(
        "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) " +
          "VALUES ($1, $2, $3, $4, 'server', $5)",
        [newId(), who.kind, person, action, jsonParam(db.pool(), data)],
      );
  } catch (error) {
    log.warn("cannot write the audit entry", { error: sqlxDisplay(error), action: dbg(action) });
  }
}

/// The notification the admins get about an update.
export function notice(title: string, body: string, version: string): Notification {
  return {
    ...Notification.new(Kind.ServerUpdate, title, body, "/settings/server#updates"),
    thread: "server.update",
    data: { version },
  };
}

/// Tells every admin: an inbox entry, their open apps, their phones.
export async function tellAdmins(app: AppState, notification: Notification): Promise<void> {
  let users: { id: string }[];
  try {
    const kc = await Keycloak.new(app);
    users = await kc.roleUsers("admin");
  } catch (error) {
    log.warn("cannot find the admins to tell about the update", { error: chainOf(error) });
    return;
  }
  for (const user of users) {
    await send(app, user.id, structuredClone(notification));
  }
}
