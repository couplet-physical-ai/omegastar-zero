//! The sidebar's layout: which modules sit at the top and which wait under More, in what order.
//! The server keeps one default that admins set, and one layout per person.
//! A person's own layout always wins; a module it leaves out takes its place from the default.

import type { ModuleSpec } from "../../core/index.ts";
import { routes } from "./handlers.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";

export {
  BUILT_IN_PINNED,
  effective,
  type Layout,
  layoutBuiltIn,
  layoutDefault,
  layoutEquals,
  LayoutSchema,
  layoutNames,
  layoutOnly,
  layoutOver,
  layoutValidate,
  MAX_MODULES,
  type Source,
} from "./layout.ts";

/**
 * Module id; it has no permissions of its own. Everyone signed in reads and keeps their own layout,
 * and only admins change the default.
 */
export const ID = "ui";

/** Migrations of this module, versions 16000 to 16999. */
export { MIGRATOR };

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Sidebar",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
