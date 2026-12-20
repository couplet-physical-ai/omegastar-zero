// Migrations of the Proxmox module, versions 15000 to 15999, byte-identical to the Rust crate's.

import { Migrator } from "../../../core/index.ts";
import m15000 from "./15000_proxmox.sql" with { type: "text" };

export const MIGRATOR = Migrator.fromFiles({ "15000_proxmox.sql": m15000 });
