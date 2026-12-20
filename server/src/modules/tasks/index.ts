// Tasks: projects, tasks, comments and labels.
//
// The work runs on a bundled task engine, Kaneo's API server (MIT).
// The server starts it when the module is on, and keeps it in step every minute (see `start`).
// The engine is only a back end.
// People use the OMZ app and the `tasks.*` operations, which the MCP server and the CLI also offer.
//
// - Every OMZ person gets an engine account ahead of time.
//   The server holds an engine API key for each, minted on their first call.
//
// - Calls run with the caller's own key, so the engine checks their rights and records them as the actor.
//   A system account only administers.
//
// - People in and out are OMZ person ids.
//   Mentions are `@[Name](person:<uuid>)` in OMZ, and the engine's own mention markup inside it.
//
// - The engine sends each project's task events back to the server, signed.
//   The module turns them into notifications.
//
// Parts of the engine's behaviour this module relies on are described next to the code that does.
// The engine is © the Kaneo contributors, MIT licence; this module holds none of its code.

import { type AppState, Migrator, type ModuleSpec, type Secret, settings } from "../../core/index.ts";
import { putSecret } from "../services/index.ts";
import { routes } from "./api.ts";
import { ENGINE_DATABASE, SYSTEM_PASSWORD, connect, forgetSession } from "./bridge.ts";
import { ENDPOINT_SETTING, type Endpoint } from "./engine.ts";
import tasksSql from "./migrations/12000_tasks.sql" with { type: "text" };
import assigneesSql from "./migrations/12001_tasks_assignees.sql" with { type: "text" };
import { openapi } from "./openapi.ts";

export { sideEngine, start } from "./engine.ts";
export { MENTIONS, TaskMentions } from "./mention.ts";
export type { Activity, Comment, Hit, Label, Link, Priority, Project, Status, Task } from "./model.ts";

/** Module id, also the prefix of its permissions. */
export const ID = "tasks";

/** Migrations of this module, versions 12000 to 12999. */
export const MIGRATOR: Migrator = Migrator.fromFiles({
  "12000_tasks.sql": tasksSql,
  "12001_tasks_assignees.sql": assigneesSql,
});

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Tasks",
    defaultEnabled: false,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

/** An engine someone else runs, for `adopt`. */
export interface Adopted {
  /** The engine's root URL, such as `http://127.0.0.1:1337`; the API answers under `/api`. */
  url: string;
  /** A browser origin the engine trusts. */
  origin: string;
  /**
   * The password of the engine's first account, which becomes the module's system account.
   * On an engine nobody signed up to yet, the account is made with it.
   */
  system_password: Secret;
  /** The engine's database, where minted keys get their rate limit lifted. Without it they keep it. */
  database_url: Secret | null;
}

/** Points the module at an engine the server does not run, in place of its own. */
export async function adopt(state: AppState, adopted: Adopted): Promise<void> {
  await putSecret(state, ID, SYSTEM_PASSWORD, adopted.system_password.expose());
  if (adopted.database_url !== null) {
    await putSecret(state, ID, ENGINE_DATABASE, adopted.database_url.expose());
  }
  const endpoint: Endpoint = {
    url: adopted.url,
    origin: adopted.origin,
    managed: false,
  };
  await settings.set(state.db().sql, ENDPOINT_SETTING, endpoint);
  forgetSession();
  await connect(state);
}
