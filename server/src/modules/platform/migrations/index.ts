/// Migrations of the platform module, versions 2000 to 2999, embedded in the binary.

import m2000 from "./2000_platform.sql" with { type: "text" };
import m2001 from "./2001_layout_locks_and_plugin_versions.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({
  "2000_platform.sql": m2000,
  "2001_layout_locks_and_plugin_versions.sql": m2001,
});
