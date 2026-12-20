/**
 * `crm.admin_install` installs (or repairs) the CRM engine.
 * `crm.admin_remove` takes it away, while its database and secrets stay.
 * `crm.admin_purge` deletes it with everything it kept.
 * Each needs `crm:admin`, writes an audit entry, and answers `{ state }` as `crm.status` does.
 */

import { type Context, Hono } from "hono";

import { type AppState, OmzError, type OmzEnv, actorOf, audit, jsonBody } from "../../core/index.ts";
import { currentState, install, purge, remove } from "./install.ts";
import { PURGE_CONFIRM, PurgeBody } from "./schemas.ts";

type Ctx = Context<OmzEnv>;

export const ADMIN = "crm:admin";
const BASE = "/api/v1/crm/admin";

export function adminRoutes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post(`${BASE}/install`, (c) => installRoute(c, state));
  app.post(`${BASE}/remove`, (c) => removeRoute(c, state));
  app.post(`${BASE}/purge`, (c) => purgeRoute(c, state));
  return app;
}

async function installRoute(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  await install(state);
  await audit.record(state.db().sql, actor, "crm.admin_install", "crm", null);
  return c.json({ state: await currentState(state) });
}

async function removeRoute(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  await remove(state, c.req.raw.signal);
  await audit.record(state.db().sql, actor, "crm.admin_remove", "crm", null);
  return c.json({ state: await currentState(state) });
}

async function purgeRoute(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = await jsonBody(c, PurgeBody);
  if (body.confirm !== PURGE_CONFIRM) {
    throw OmzError.domain(400, "crm_confirm", `type ${PURGE_CONFIRM} to confirm`, `Send {"confirm": "${PURGE_CONFIRM}"}.`);
  }
  await purge(state, c.req.raw.signal);
  await audit.record(state.db().sql, actor, "crm.admin_purge", "crm", null);
  return c.json({ state: await currentState(state) });
}
