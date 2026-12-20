//! What a built-in role given to an API key as a scope holds.
//!
//! A person holds a role's permissions through Keycloak's composite roles, and their session sees them all.
//! A key carries only the names it was given. So a key made on v0.3.0 and scoped to `member` holds the permissions
//! the member role grants, each still only while its owner holds it.
//! Like every key made before a module came, it holds none of that module's permissions.
//! A key made before the update keeps what it held on v0.2.5: the role's name only, which opens nothing.

import type { AppState } from "../../core/index.ts";
import { logger } from "../../core/index.ts";
import { implied } from "./access.ts";
import { catalog } from "./auth.ts";
import { LoadingCache } from "./cache.ts";
import { Keycloak } from "./kc.ts";

/// Built-in roles a key's scope stands for with their permissions. `admin` holds everything already.
const EXPANDED: readonly string[] = ["member", "guest"];
/// How long a role's permissions are kept, as a person's roles are.
const TTL_MS = 60_000;

const log = logger("omz_identity");
const GRANTS = new LoadingCache<string[], AppState>(loadGrants, TTL_MS);

/// The catalog permissions role `name` grants: its composites, with what each level holds (write holds read).
async function loadGrants(name: string, state: AppState): Promise<string[]> {
  const kc = await Keycloak.new(state);
  const composites = await kc.getJson<unknown[]>(kc.url(["roles", name, "composites"]), "role");
  const granted = composites.flatMap((composite) => {
    const named = typeof composite === "object" && composite !== null ? (composite as Record<string, unknown>)["name"] : undefined;
    return typeof named === "string" ? [named] : [];
  });
  return implied(granted, catalog(state));
}

/// `scopes` with the permissions of each built-in role among them, in order, each once.
/// A role adds nothing of the modules in `later`, which came after the key was made.
/// When Keycloak cannot say what a role grants, the key holds the role's name alone, as before.
export async function withRoleGrants(
  state: AppState,
  scopes: readonly string[],
  later: readonly string[] = [],
): Promise<string[]> {
  const out = [...scopes];
  for (const role of scopes) {
    if (!EXPANDED.includes(role)) continue;
    try {
      out.push(...(await GRANTS.get(role, state)).filter((permission) => !later.includes(moduleOf(permission))));
    } catch (error) {
      log.warn("could not read what a role grants; the key holds its name only", { role, error: String(error) });
    }
  }
  return [...new Set(out)];
}

/// The module a permission belongs to: `drive` for `drive:read`.
function moduleOf(permission: string): string {
  const colon = permission.lastIndexOf(":");
  return colon < 0 ? permission : permission.slice(0, colon);
}

/// Forgets the roles' permissions, as when a module adds or drops its defaults.
export function forgetRoleGrants(): void {
  GRANTS.clear();
}

/// Sets what `role` grants, for tests.
export function rememberRoleGrants(role: string, grants: readonly string[]): void {
  GRANTS.put(role, [...grants], 600_000);
}
