//
// Meetings: video calls on the bundled Jitsi Meet at `meet.<domain>`.
// The service is core but needs a domain: it is off until one is set, the domain flow turns it on,
// and removing the domain turns it off. Signed-in people join with a room token the daemon signs for them.

import { type ModuleSpec, Migrator } from "../../core/index.ts";
import { routes } from "./handlers.ts";
import meet14000 from "./migrations/14000_meet.sql" with { type: "text" };
import { openapi } from "./openapi.ts";

export { MeetError } from "./error.ts";
export * as model from "./model.ts";
export { Meet } from "./service.ts";
export * as token from "./token.ts";

/** The module id, the service id in the domain flow and the permission prefix. */
export const ID = "meet";

/** Migrations of this module, versions 14000 to 14999. */
export const MIGRATOR: Migrator = Migrator.fromFiles({ "14000_meet.sql": meet14000 });

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Meetings",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
