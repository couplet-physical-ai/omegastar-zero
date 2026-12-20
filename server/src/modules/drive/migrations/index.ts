/** Migrations of the Drive module, versions 18000 to 18999, embedded in the binary. Add a file and a line for each new one. */

import m18000 from "./18000_drive.sql" with { type: "text" };
import m18001 from "./18001_drive_live.sql" with { type: "text" };
import m18002 from "./18002_drive_handover_pending.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({
  "18000_drive.sql": m18000,
  "18001_drive_live.sql": m18001,
  "18002_drive_handover_pending.sql": m18002,
});
