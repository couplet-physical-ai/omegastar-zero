//! Local root access: root on the server machine calls its API over the loopback with the local admin
//! token (`contract/server-api.md`), pinning the certificate the way `omzero status` does.

import { existsSync, statSync } from "node:fs";

import type { Config } from "../core/index.ts";
import { Secret } from "../lib/profile/index.ts";
import { Client } from "./client.ts";
import { withContext } from "./errors.ts";
import { loadServerConfig } from "./pair.ts";

/** The setup module, loaded only when local root access is in play (it is heavier than the CLI's base). */
function setup(): Promise<typeof import("../modules/setup/index.ts")> {
  return import("../modules/setup/index.ts");
}

let forced = false;

/** Makes every command use local root access, as `--local` asks; `force(false)` undoes it (tests share one process). */
export function force(on = true): void {
  forced = on;
}

/**
 * Whether to use local root access: with `--local` or `OMZ_LOCAL=1`, or automatically when root
 * runs a command on the server machine without `OMZ_URL` or `OMZ_PROFILE` naming another server.
 */
export async function loadLocalWanted(): Promise<boolean> {
  return (
    forced ||
    process.env.OMZ_LOCAL === "1" ||
    (isRoot() && !set("OMZ_URL") && !set("OMZ_PROFILE") && (await tokenExists()))
  );
}

/** Whether the variable `name` is set and not empty. */
function set(name: string): boolean {
  return (process.env[name] ?? "") !== "";
}

async function tokenExists(): Promise<boolean> {
  let loaded: Config;
  try {
    loaded = await loadServerConfig();
  } catch {
    return false;
  }
  return existsSync((await setup()).localAdmin.tokenPath(loaded.dataDir));
}

function isRoot(): boolean {
  try {
    return statSync("/proc/self").uid === 0;
  } catch {
    return false;
  }
}

/** A client for the server on this machine acting as local root. */
export async function loadLocalClient(): Promise<Client> {
  return loadClientFor(await loadServerConfig());
}

/** [`client`] for the server with `config`. */
export async function loadClientFor(server: Config): Promise<Client> {
  const { localAdmin, tls } = await setup();
  const token = withContext(
    "cannot read the local admin token: run this as root on the server, while the server runs",
    () => localAdmin.read(server.dataDir),
  );
  const pinned = withContext("cannot read the server certificate", () => tls.fingerprint(server));
  const profile = { url: `https://127.0.0.1:${server.listen.port}`, fingerprint: pinned };
  return Client.local(profile, new Secret(`${localAdmin.SCHEME}${token}`));
}
