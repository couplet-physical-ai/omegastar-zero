/** Migrations of the expenses module, versions 19000 to 19999, embedded in the binary. Add a file and a line for each new one. */

import m19000 from "./19000_expenses.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({ "19000_expenses.sql": m19000 });
