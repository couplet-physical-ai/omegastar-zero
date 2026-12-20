//! The `server.update.*` operations: the version this server runs, the latest release, Check now, Update now.
//! And the settings. Admins, agents over MCP and `omzero server update …` all use them.
//!
//! The OpenAPI document of these operations (utoipa `UpdateApi`:
//! server.update.status, check, apply, settings, settings_set) lives in the module's `openapi.ts`.

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  actorOf,
  type Config,
  jsonBody,
  type OmzEnv,
  OmzError,
  serde,
  string,
} from "../../../core/index.ts";
import { CURRENT } from "../../../lib/update/errors.ts";
import { excerpt } from "../../../lib/update/release.ts";
import type { Setup } from "../machine.ts";
import { install, Machine, type RunView, currentRun, running, start } from "./apply.ts";
import { check as checkNow, judge, nextCheck, source } from "./schedule.ts";
import {
  audit,
  type Checked,
  loadChecked,
  loadSettings,
  requester,
  SettingsChange,
  saveSettings,
  type UpdateSettings,
} from "./store.ts";

type Ctx = Context<OmzEnv>;

const ADMIN = "platform:admin";
/// How much of the release notes the status carries.
const EXCERPT = 600;

export function router(setup: Setup): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/server/update", (c) => status(setup, c));
  app.post("/api/v1/server/update/check", (c) => check(setup, c));
  app.post("/api/v1/server/update/apply", (c) => apply(setup, c));
  app.get("/api/v1/server/update/settings", (c) => settings(setup, c));
  app.patch("/api/v1/server/update/settings", (c) => settingsSet(setup, c));
  return app;
}

/// The latest release the last check found.
export interface LatestView {
  version: string;
  /// When it was published (RFC 3339).
  published_at: string | null;
  /// The start of its release notes (Markdown).
  notes: string;
  /// Where the full notes are.
  notes_url: string | null;
}

/// Whether this server can install releases itself.
export interface SelfUpdate {
  supported: boolean;
  /// Why not, when it cannot: then the installer updates it.
  reason: string | null;
}

/// The server's version, the latest release, the update running or last run, and the settings.
export interface UpdateView {
  /// The version this server runs.
  current: string;
  /// The latest release the last check found; null before the first check.
  latest: LatestView | null;
  /// Whether `latest` is newer than `current`.
  available: boolean;
  /// Whether Update now can install `latest`.
  installable: boolean;
  /// Why `latest` needs the installer, or why this server cannot update itself.
  blocked: string | null;
  checked_at: string | null;
  /// Why the last check failed; `latest` is then what an earlier check found.
  check_error: string | null;
  /// When the next scheduled check runs; null with automatic checks off.
  next_check: string | null;
  /// Where releases come from: GitHub Releases, or the `OMZ_RELEASE_BASE` or `OMZ_RELEASE_API` given.
  source: string;
  self_update: SelfUpdate;
  /// The update running or last run.
  run: RunView | null;
  settings: UpdateSettings;
}

/// What Update now installs: the latest release, which must be `version` when given.
/// `#[serde(default, deny_unknown_fields)]`.
export interface ApplyRequest {
  /// The version the admin saw; the update stops when the latest release is another one.
  version?: string | undefined;
}

/// `#[serde(default, deny_unknown_fields)] struct ApplyRequest { version: Option<String> }`.
/// The `default: null` field metadata matches utoipa's schema for a `#[serde(default)]` struct.
export const ApplyRequestSchema = serde(
  z
    .object({
      version: string()
        .nullish()
        .describe("The version the admin saw; the update stops when the latest release is another one.")
        .meta({ default: null }),
    })
    .strict(),
  { name: "ApplyRequest", default: true },
)
  .describe("What Update now installs: the latest release, which must be `version` when given.")
  .transform((read): ApplyRequest => ({ version: read.version ?? undefined }));

/// The view from what is known, without asking the source.
export function view(config: Config, checked: Checked, chosen: UpdateSettings, machine: Machine): UpdateView {
  const judgement = checked.release === null ? undefined : judge(checked.release);
  const found = install(machine);
  let available = false;
  let manual: string | null = null;
  if (judgement !== undefined) {
    if (!judgement.ok) {
      available = false;
      manual = judgement.error;
    } else if (judgement.value.verdict === "newer") {
      available = true;
    } else if (judgement.value.verdict === "manual") {
      available = true;
      manual = judgement.value.reason;
    }
  }
  const unsupported = found.ok ? null : found.error;
  const installable = available && manual === null && unsupported === null;
  const release = checked.release;
  return {
    current: CURRENT,
    latest:
      release === null
        ? null
        : {
            version: release.version,
            published_at: release.published_at,
            notes: excerpt(release, EXCERPT),
            notes_url: release.notes_url,
          },
    available,
    installable,
    blocked: manual ?? (available ? unsupported : null),
    checked_at: checked.at,
    check_error: checked.error,
    next_check: nextCheck(chosen, checked.at),
    source: source().describe(),
    self_update: { supported: unsupported === null, reason: unsupported },
    run: currentRun(config) ?? null,
    settings: chosen,
  };
}

async function current(setup: Setup): Promise<UpdateView> {
  const app = setup.app();
  const checked = await loadChecked(app);
  const chosen = await loadSettings(app);
  return view(app.config(), checked, chosen, Machine.this());
}

/// A `409` with its own hint.
function refuse(code: string, message: string, hint: string): OmzError {
  return OmzError.domain(409, code, message, hint);
}

function ready(setup: Setup): void {
  if (setup.app().mode() !== "ready") {
    throw refuse("setup_incomplete", "the server is still being set up", "Finish setup first.");
  }
}

const FOLLOW = "Follow it with server.update.status.";
const INSTALLER = "Update this server with the installer; see docs/upgrade.md.";
const LATER = "Check again later.";

/// `server.update.status`.
async function status(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  ready(setup);
  return c.json(await current(setup));
}

/// `server.update.check`.
async function check(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  ready(setup);
  const checked = await checkNow(setup.app());
  const data = { error: checked.error, latest: checked.release === null ? null : checked.release.version };
  await audit(setup.app(), requester(actor), "server.update.check", data);
  return c.json(await current(setup));
}

/// axum's `Option<Json<T>>`: no `Content-Type` is no body; otherwise the body must be JSON of `T`.
async function optionalJson<S extends z.ZodType>(c: Ctx, schema: S): Promise<z.output<S> | undefined> {
  if (c.req.header("content-type") === undefined) {
    return undefined;
  }
  return jsonBody(c, schema);
}

/// `server.update.apply`.
async function apply(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const body = await optionalJson(c, ApplyRequestSchema);
  actor.require(ADMIN);
  ready(setup);
  if (running(setup.app().config())) {
    throw refuse("update_running", "an update is already running", FOLLOW);
  }
  const found = install(Machine.this());
  if (!found.ok) {
    throw refuse("update_unsupported", found.error, INSTALLER);
  }
  const checked = await checkNow(setup.app());
  const release = checked.release;
  if (release === null) {
    const why = checked.error ?? "no release was found";
    throw refuse("update_unavailable", why, LATER);
  }
  const wanted = body?.version;
  if (wanted !== undefined && wanted.replace(/^v+/, "") !== release.version) {
    throw refuse(
      "update_version_changed",
      `the latest release is ${release.version}, not ${wanted}`,
      "Read server.update.status and ask for the version it names.",
    );
  }
  const judged = judge(release);
  if (!judged.ok) {
    throw refuse("update_unavailable", judged.error, LATER);
  }
  switch (judged.value.verdict) {
    case "newer":
      break;
    case "up_to_date": {
      const why = `this server already runs ${CURRENT}, and the latest release is ${release.version}`;
      throw refuse("update_unavailable", why, LATER);
    }
    case "manual":
      throw refuse("update_manual", judged.value.reason, INSTALLER);
  }
  if (!start(setup, found.value, release, requester(actor))) {
    throw refuse("update_running", "an update is already running", FOLLOW);
  }
  return c.json(await current(setup), 202);
}

/// `server.update.settings`.
async function settings(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  ready(setup);
  return c.json(await loadSettings(setup.app()));
}

/// `server.update.settings_set`.
async function settingsSet(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const change = await jsonBody(c, SettingsChange.schema);
  actor.require(ADMIN);
  ready(setup);
  const app = setup.app();
  const next = SettingsChange.applyTo(change, await loadSettings(app));
  await saveSettings(app, next);
  await audit(app, requester(actor), "server.update.settings", next);
  return c.json(next);
}
