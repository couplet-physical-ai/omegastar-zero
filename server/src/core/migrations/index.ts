/// Core's own migrations, versions 1000 to 1999, embedded in the binary.

import core from "./1000_core.sql" with { type: "text" };

import { Migrator } from "../migrate.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({ "1000_core.sql": core });
