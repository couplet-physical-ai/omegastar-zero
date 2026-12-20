/**
 * `drive.admin_*`: install, turn on and off, reconfigure, remove and purge the engine, its settings, people's
 * quotas, the sign-in secret and a resync. All need `drive:admin`.
 */

import { type Context, Hono } from "hono";

import { type AppState, OmzError, type OmzEnv, actorOf, audit, jsonBody, pathUuid } from "../../core/index.ts";
import { asPerson, SYSTEM } from "./backend.ts";
import { backendOf, rememberIdentity } from "./context.ts";
import * as engine from "./engine.ts";
import { ADMIN, BASE, errors, InstallBody, PurgeBody, QuotaBody, SettingsPatch } from "./model.ts";

type Ctx = Context<OmzEnv>;

const at = (path: string): string => `${BASE}/admin${path}`;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get(at("/status"), (c) => run(c, state, "status"));
  app.post(at("/install"), (c) => install(c, state));
  app.post(at("/enable"), (c) => run(c, state, "enable"));
  app.post(at("/disable"), (c) => run(c, state, "disable"));
  app.post(at("/reconfigure"), (c) => run(c, state, "reconfigure"));
  app.post(at("/remove"), (c) => run(c, state, "remove"));
  app.post(at("/purge"), (c) => purge(c, state));
  app.get(at("/settings"), (c) => settingsGet(c, state));
  app.patch(at("/settings"), (c) => settingsSet(c, state));
  app.get(at("/quota/:person"), (c) => quotaGet(c, state));
  app.put(at("/quota/:person"), (c) => quotaSet(c, state));
  app.post(at("/secrets/rotate"), (c) => run(c, state, "rotate"));
  app.post(at("/sync"), (c) => run(c, state, "sync"));
  return app;
}

type Step = "status" | "enable" | "disable" | "reconfigure" | "remove" | "rotate" | "sync";

async function run(c: Ctx, state: AppState, step: Step): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const signal = c.req.raw.signal;
  switch (step) {
    case "status":
      break;
    case "enable":
      await engine.setEnabled(state, true, signal);
      break;
    case "disable":
      await engine.setEnabled(state, false, signal);
      break;
    case "reconfigure":
      await engine.reconfigure(state, signal);
      break;
    case "remove":
      await engine.remove(state, signal);
      break;
    case "rotate":
      await engine.rotateSecret(state, signal);
      break;
    case "sync":
      await sync(state);
      break;
  }
  if (step !== "status") await audit.record(state.db().sql, actor, `drive.admin_${step === "rotate" ? "secret_rotate" : step}`, "drive", null);
  return c.json(await engine.status(state));
}

/** Re-applies sign-in clients and roles, and refreshes the engine ids of the people OMZ knows. */
async function sync(state: AppState): Promise<void> {
  await engine.reconfigure(state);
  const backend = await backendOf(state);
  const people = await state.db().sql.unsafe<{ id: string }[]>("SELECT person_id::text AS id FROM omz.drive_people");
  for (const person of people) {
    await rememberIdentity(state, backend, person.id).catch(() => undefined);
  }
}

async function install(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = c.req.header("content-type")?.includes("json") === true ? await jsonBody(c, InstallBody) : {};
  await engine.install(state, { storage_class: body.storage_class ?? null, size_gib: body.size_gib ?? null });
  await audit.record(state.db().sql, actor, "drive.admin_install", "drive", { storage_class: body.storage_class ?? null, size_gib: body.size_gib ?? null });
  return c.json(await engine.status(state), 202);
}

async function purge(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = await jsonBody(c, PurgeBody);
  if (body.confirm !== "drive") throw errors.confirm();
  await engine.purge(state, c.req.raw.signal);
  await audit.record(state.db().sql, actor, "drive.admin_purge", "drive", null);
  return c.json(await engine.status(state));
}

async function settingsGet(c: Ctx, state: AppState): Promise<Response> {
  actorOf(c).require(ADMIN);
  return c.json(await engine.loadSettings(state));
}

async function settingsSet(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = await jsonBody(c, SettingsPatch);
  if (typeof body.backup_dir === "string" && (!body.backup_dir.startsWith("/") || body.backup_dir.split("/").includes(".."))) {
    throw OmzError.field("invalid_backup_dir", "backup_dir", "Give an absolute folder on the server, such as /data/backups/drive.");
  }
  const kept = await engine.loadSettings(state);
  const next = await engine.saveSettings(state, {
    default_quota: body.default_quota === undefined ? kept.default_quota : body.default_quota,
    storage_class: body.storage_class === undefined ? kept.storage_class : body.storage_class,
    size_gib: body.size_gib ?? kept.size_gib,
    backup_dir: body.backup_dir === undefined ? kept.backup_dir : body.backup_dir,
  });
  await audit.record(state.db().sql, actor, "drive.admin_settings_set", "drive", next);
  return c.json(next);
}

async function personalDrive(state: AppState, person: string, signal: AbortSignal): Promise<string> {
  const rows = await state.db().sql.unsafe<{ active: boolean }[]>("SELECT active FROM omz.people WHERE id = $1", [person]);
  if (rows[0] === undefined) throw OmzError.notFound("person");
  const backend = await backendOf(state, signal);
  const identity = await rememberIdentity(state, backend, person);
  if (identity.personal_drive_id === null) throw errors.notFound("drive");
  void asPerson;
  return identity.personal_drive_id;
}

async function quotaGet(c: Ctx, state: AppState): Promise<Response> {
  actorOf(c).require(ADMIN);
  const person = pathUuid(c, "person");
  const driveId = await personalDrive(state, person, c.req.raw.signal);
  const backend = await backendOf(state);
  return c.json((await backend.drive(SYSTEM, driveId)).quota);
}

async function quotaSet(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const person = pathUuid(c, "person");
  const body = await jsonBody(c, QuotaBody);
  if (body.total === undefined) throw OmzError.field("invalid_body", "total", "Send total: bytes, or null for no limit.");
  const driveId = await personalDrive(state, person, c.req.raw.signal);
  const backend = await backendOf(state);
  const drive = await backend.updateDrive(SYSTEM, driveId, { quota: body.total });
  await audit.record(state.db().sql, actor, "drive.admin_quota_set", `person:${person}`, { total: body.total });
  return c.json(drive.quota);
}
