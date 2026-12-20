// Sign's migrations, versions 17000 to 17999, embedded in the binary.

import { Migrator } from "../../../core/index.ts";
import sign17000 from "./17000_sign.sql" with { type: "text" };

export const MIGRATOR: Migrator = Migrator.fromFiles({ "17000_sign.sql": sign17000 });
