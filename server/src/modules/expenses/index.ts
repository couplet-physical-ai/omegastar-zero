/**
 * Expenses:  and a done flag. Replace them with the module's own records.
 * Other modules import what they need from this file only.
 */

import type { ModuleSpec } from "../../core/index.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";
import { routes } from "./routes.ts";

export type { Expense, ExpensePage, Policy, Receipt } from "./model.ts";
export { ADMIN, READ, WRITE } from "./routes.ts";

/** Module id: the URL segment `/api/v1/expenses`, the permission prefix `expenses:` and the table prefix `omz.expenses_`. */
export const ID = "expenses";

/** Migrations of this module, versions 19000 to 19999. */
export { MIGRATOR };

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Expenses",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
