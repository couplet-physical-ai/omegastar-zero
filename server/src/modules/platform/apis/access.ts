// Config APIs have three permissions: `x.<slug>:read`, `x.<slug>:write` and `x.<slug>:admin`.
// Identity lists them in its catalog and makes them Keycloak roles, so Access grants them like a module's.
//
// Creating an API registers it, and so does the save that restores an archived one. Its roles are always the same
// three, so a plain update of a live API whose roles this server made leaves Keycloak alone. Each start registers
// every stored API again, archived ones included.
//
// Archiving keeps the roles and every grant of them, so a save that restores the API finds them as they were.
// While it is archived its records answer 404, so a grant opens nothing. Only a purge takes the roles away.
// Tests that compose other modules only have no access module, and nothing to manage.

import { type AppState, logger, query } from "../../../core/index.ts";
import { announce, type ModuleAccess, registerModule, unregisterModule } from "../../identity/index.ts";

const log = logger("omz_platform::apis::access");

/// How long the start waits between attempts while Keycloak cannot be reached, and how many it makes.
const RETRY_AFTER_MS = 30_000;
const ATTEMPTS = 20;

/** The access of config API `slug`: the three levels, no other permissions and no defaults for built-in roles. */
export function apiAccess(slug: string): ModuleAccess {
  return { id: `x.${slug}`, permissions: {}, defaults: {} };
}

function managed(state: AppState): boolean {
  return state.module("access") !== undefined;
}

const REGISTERED = Symbol("platform.apis.registered");

/** The config APIs whose roles this server made, by a save or the start. A failed attempt takes the API out. */
function registered(state: AppState): Set<string> {
  return state.extension(REGISTERED, () => new Set<string>());
}

/** Gives config API `slug` its roles. A failure is logged; its next save or the next start registers it again. */
export async function register(state: AppState, slug: string): Promise<void> {
  if (!managed(state)) return;
  try {
    await registerModule(state, apiAccess(slug));
    registered(state).add(slug);
  } catch (error) {
    registered(state).delete(slug);
    log.warn("cannot register the permissions of a config API", { slug, error });
  }
}

/**
 * Registers the roles of config API `slug` after a save that made it live (`wasLive` false).
 * An update of a live API registers them only when this server has not made them yet.
 * Other updates need no Keycloak call.
 */
export async function saved(state: AppState, slug: string, wasLive: boolean): Promise<void> {
  if (wasLive && registered(state).has(slug)) return;
  await register(state, slug);
}

/** Takes the roles of a purged config API away, and every grant of them. A failure is logged. */
export async function unregister(state: AppState, slug: string): Promise<void> {
  if (!managed(state)) return;
  registered(state).delete(slug);
  try {
    await unregisterModule(state, `x.${slug}`);
  } catch (error) {
    log.warn("cannot remove the permissions of a config API", { slug, error });
  }
}

/** The stored config APIs, live and archived. A purged one has no row left. */
async function slugs(state: AppState): Promise<string[]> {
  const rows = await query(() =>
    state.db().pool().unsafe<{ slug: string }[]>("SELECT slug FROM omz.platform_apis ORDER BY slug"),
  );
  return rows.map((row) => row.slug);
}

/**
 * At start: every stored config API joins the catalog at once, then gets its Keycloak roles.
 * APIs made before their roles existed (v0.2.5) get them here. Archived ones keep theirs, so their grants stay
 * listed and editable in Access and a restore finds them.
 * While Keycloak cannot be reached, this is tried again for a while.
 */
export async function sync(state: AppState): Promise<void> {
  if (!managed(state)) return;
  const stored = await slugs(state);
  for (const slug of stored) announce(apiAccess(slug));
  let left = stored;
  for (let attempt = 1; left.length > 0; attempt += 1) {
    const failed: string[] = [];
    for (const slug of left) {
      try {
        await registerModule(state, apiAccess(slug));
        registered(state).add(slug);
      } catch (error) {
        failed.push(slug);
        if (attempt === ATTEMPTS) log.warn("cannot sync the permissions of a config API", { slug, error });
      }
    }
    left = failed;
    if (left.length === 0 || attempt === ATTEMPTS) return;
    await sleep(RETRY_AFTER_MS);
  }
}

/** A pause that does not keep the process alive. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}
