import type { Hono } from "hono";

import { OmzError } from "./error.ts";
import type { OmzEnv } from "./hono.ts";
import type { Migrator } from "./migrate.ts";
import type { OpenApi } from "./openapi.ts";
import type { AppState } from "./state.ts";

/// What a module contributes to the server. `server/src/server/modules.ts` lists every module.
export interface ModuleSpec {
  /// Stable id, also the prefix of the module's permissions (`people` gives `people:read`).
  id: string;
  /// Name shown in the app.
  name: string;
  defaultEnabled: boolean;
  /// The module's migrations, numbered inside its own version range; `null` when it has none.
  migrations: Migrator | null;
  /// Builds the module's routes. The server answers 404 `module_disabled` on them while the module is disabled.
  routes: (state: AppState) => Hono<OmzEnv>;
  /// Every operation the module serves, exactly as the Rust module's utoipa document.
  /// The MCP server and the CLI generate their tools and commands from it.
  /// Like the Rust `fn() -> OpenApi`, it answers the same document on every call,
  /// so the server merges the fragments again only when a module is switched on or off.
  openapi: () => OpenApi;
}

export type ModuleState = "enabled" | "disabled";

export const ModuleState = {
  isEnabled(state: ModuleState): boolean {
    return state === "enabled";
  },
  from(enabled: boolean): ModuleState {
    return enabled ? "enabled" : "disabled";
  },
};

/// A module in the running server: its spec and whether it is enabled right now.
export class Module {
  private enabled: boolean;

  constructor(readonly spec: ModuleSpec) {
    this.enabled = spec.defaultEnabled;
  }

  state(): ModuleState {
    return ModuleState.from(this.enabled);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /// Internal: [`syncStates`] and [`setState`] keep this in step with `omz.modules`.
  setStateInMemory(state: ModuleState): void {
    this.enabled = state === "enabled";
  }
}

/// Gives every module without a row in `omz.modules` its default state.
/// Then loads the stored state of all modules into `state`.
export async function syncStates(state: AppState): Promise<void> {
  const db = state.db();
  const ids = state.modules().map((module) => module.spec.id);
  const enabled = state.modules().map((module) => module.spec.defaultEnabled);
  try {
    await db.sql.unsafe(
      "INSERT INTO omz.modules (id, enabled) SELECT * FROM unnest($1::text[], $2::bool[]) ON CONFLICT (id) DO NOTHING",
      [db.sql.array(ids) as never, db.sql.array(enabled) as never],
    );
    const rows = (await db.sql.unsafe("SELECT id, enabled FROM omz.modules")) as unknown as {
      id: string;
      enabled: boolean;
    }[];
    for (const row of rows) {
      state.module(row.id)?.setStateInMemory(ModuleState.from(row.enabled));
    }
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// Enables or disables module `id`, in the database and in the running server.
export async function setState(state: AppState, id: string, next: ModuleState): Promise<void> {
  const module = state.module(id);
  if (module === undefined) throw OmzError.notFound("module");
  const db = state.db();
  try {
    await db.sql.unsafe(
      "INSERT INTO omz.modules (id, enabled) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()",
      [id, next === "enabled"],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  module.setStateInMemory(next);
}
