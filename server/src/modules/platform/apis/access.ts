// Config APIs have three permissions: `x.<slug>:read`, `x.<slug>:write` and `x.<slug>:admin`.
// Identity lists them in its catalog and makes them Keycloak roles, so Access grants them like a module's.
// Saving a live API registers it; each start does so again.
// Archiving or purging it takes the roles away, and every grant of them.
// A later save of an archived API makes the roles anew, without the old grants.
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

/** Gives config API `slug` its roles. A failure is logged; the next start registers it again. */
export async function register(state: AppState, slug: string): Promise<void> {
  if (!managed(state)) return;
  try {
    await registerModule(state, apiAccess(slug));
  } catch (error) {
    log.warn("cannot register the permissions of a config API", { slug, error });
  }
}

/** Takes the roles of an archived or purged config API away. A failure is logged; the next start tries again. */
export async function unregister(state: AppState, slug: string): Promise<void> {
  if (!managed(state)) return;
  try {
    await unregisterModule(state, `x.${slug}`);
  } catch (error) {
    log.warn("cannot remove the permissions of a config API", { slug, error });
  }
}

/** The stored config APIs: the live ones, then the archived ones. */
async function slugs(state: AppState): Promise<[live: string[], archived: string[]]> {
  const rows = await query(() =>
    state.db().pool().unsafe<{ slug: string; status: string }[]>(
      "SELECT slug, status::text AS status FROM omz.platform_apis ORDER BY slug",
    ),
  );
  const live = rows.filter((row) => row.status === "live").map((row) => row.slug);
  return [live, rows.filter((row) => row.status !== "live").map((row) => row.slug)];
}

/**
 * At start: every live config API joins the catalog at once, then gets its Keycloak roles.
 * APIs made before their roles existed (v0.2.5) get them here, and archived ones lose roles a failed archive left.
 * While Keycloak cannot be reached, this is tried again for a while.
 */
export async function sync(state: AppState): Promise<void> {
  if (!managed(state)) return;
  const [live, archived] = await slugs(state);
  for (const slug of live) announce(apiAccess(slug));
  let left: [slug: string, wanted: boolean][] = [
    ...live.map((slug): [string, boolean] => [slug, true]),
    ...archived.map((slug): [string, boolean] => [slug, false]),
  ];
  for (let attempt = 1; left.length > 0; attempt += 1) {
    const failed: [string, boolean][] = [];
    for (const [slug, wanted] of left) {
      try {
        if (wanted) await registerModule(state, apiAccess(slug));
        else await unregisterModule(state, `x.${slug}`);
      } catch (error) {
        failed.push([slug, wanted]);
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
