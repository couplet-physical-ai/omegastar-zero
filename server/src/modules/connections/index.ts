//
// Connections: a service catalogue with approval-based grants and a credential-injecting proxy.

import { type ModuleSpec, Migrator } from "../../core/index.ts";
import { routes } from "./api.ts";
import { openapi } from "./openapi.ts";
import m5000 from "./migrations/5000_connections.sql" with { type: "text" };

/** Module id, also the prefix of its permissions. */
export const ID = "connections";

/** Migrations of this module, versions 5000 to 5999. */
export const MIGRATOR = Migrator.fromFiles({ "5000_connections.sql": m5000 });

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Connections",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
