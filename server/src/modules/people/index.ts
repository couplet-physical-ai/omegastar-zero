//! People: the directory of people, teams, departments and the org chart.

import { Migrator, type ModuleSpec } from "../../core/index.ts";
import { routes } from "./handlers.ts";
import m4000 from "./migrations/4000_people.sql" with { type: "text" };
import m4001 from "./migrations/4001_invites_and_emails.sql" with { type: "text" };
import { openapi } from "./openapi.ts";

export * as model from "./model.ts";
export { type NewPerson, PasswordKind } from "./model.ts";
export { createPerson, deactivatePerson, deletePerson } from "./service.ts";

export const ID = "people";

/// Migrations of this module, versions 4000 to 4999.
export const MIGRATOR = Migrator.fromFiles({
  "4000_people.sql": m4000,
  "4001_invites_and_emails.sql": m4001,
});

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "People",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
