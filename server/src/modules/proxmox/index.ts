// Proxmox: live and historical monitoring of Proxmox VE clusters and hosts.
//
// Everything comes from each host's own API at `https://<host>:8006/api2/json`, read with a read-only token.
// The daemon polls every enrolled cluster every few seconds, keeps the latest state in memory, streams
// the changes to open screens and runs the alert rules over every poll.
// History is read from the hosts' own round-robin databases when asked.
// Nothing runs on the hosts.
//
// A host joins with one command run as root on any of its nodes.
// The script makes the `OMZMonitor` role, the `omz@pve` user and a token `omz@pve!omz-<random hex>`.
// It sends them back with the node's certificate fingerprint, which the daemon pins:
// self-signed node certificates work as they are.

import type { ModuleSpec } from "../../core/index.ts";
import { routes } from "./api.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";

export { ProxmoxError } from "./error.ts";
export { start } from "./poller.ts";
/** `pub mod model`: the request and answer bodies. */
export * as model from "./model.ts";
export { MIGRATOR, openapi };

/** The module id and the prefix of its permissions. */
export const ID = "proxmox";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Proxmox",
    defaultEnabled: false,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
