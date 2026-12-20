/**
 * Audit: reads the audit log that every module writes through core's `audit.record`.
 * Read only. It owns no tables and no migrations.
 */

import type { ModuleSpec } from "../../core/index.ts";
import { openapi } from "./openapi.ts";
import { routes } from "./routes.ts";

export { READ } from "./routes.ts";

/** Module id: the URL segment `/api/v1/audit` and the permission prefix `audit:`. */
export const ID = "audit";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Audit",
    defaultEnabled: true,
    migrations: null,
    routes,
    openapi,
  };
}
