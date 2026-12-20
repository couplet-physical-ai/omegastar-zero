/// Migrations of the ui module, versions 16000 to 16999, embedded in the binary.

import m16000 from "./16000_ui.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({ "16000_ui.sql": m16000 });
