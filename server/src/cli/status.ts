//! `omzero status`: the daemon and setup state of the server on this machine.

import { spawnSync } from "node:child_process";

import { client as setupClient, pairing, tls as setupTls } from "../modules/setup/index.ts";
import { withContext } from "./errors.ts";
import { type View, follow, requireRoot } from "./install.ts";
import { compareUtf8 } from "../core/json.ts";
import { config } from "./pair.ts";
import { padEnd, padStart } from "./render.ts";

const { fetchState, health, pinnedClient } = setupClient;
const { fingerprint } = setupTls;

/** Why `omzero status` fails on a machine without the server, and what to use there instead. */
const NOT_HERE =
  "no Omegastar Zero server is installed on this machine. Run `sudo omzero status` on the server, " +
  "or `omzero setup status` here for a server you paired with";

export interface Args {
  /** Follow the setup progress until it is done */
  watch: boolean;
  /** With --watch, print plain lines instead of the full-screen view */
  plain: boolean;
}

function serviceState(): string {
  const out = spawnSync("systemctl", ["is-active", "omegastar-zero.service"], { stdio: ["ignore", "pipe", "pipe"] });
  if (out.error !== undefined) {
    return `unknown (${out.error.message})`;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(out.stdout).trim();
}

function println(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Rust `{:?}` of a unit enum variant from its serde (snake_case) name: `database` → `Database`. */
function debugVariant(wire: string): string {
  return wire
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export async function run(args: Args): Promise<void> {
  const loaded = config();
  if (args.watch) {
    requireRoot();
    const view: View = args.plain ? "Plain" : "Screen";
    return follow(loaded, view);
  }
  println(`service:  ${serviceState()}`);
  let code: pairing.PairingCode | undefined;
  try {
    code = pairing.load(loaded.dataDir);
  } catch {
    code = undefined;
  }
  const pinned: string = code !== undefined ? code.f : withContext(NOT_HERE, () => fingerprint(loaded));
  const base = `https://127.0.0.1:${loaded.listen.port}`;
  const client = pinnedClient(pinned);
  const answer = await health(client, base);
  println(`server:   ${base} (version ${answer.version}, fingerprint ${pinned})`);
  println(`mode:     ${answer.mode}`);
  const line = servicesLine(answer.services ?? {});
  if (line !== undefined) {
    println(line);
  }
  if (answer.mode !== "setup") {
    return;
  }
  const state = await fetchState(client, base, code?.t);
  if (state.pairing_code !== undefined && state.pairing_code !== null) {
    println(`pairing:  ${state.pairing_code}`);
  }
  if (state.needs !== undefined && state.needs !== null) {
    println(`needs:    ${debugVariant(String(state.needs))}`);
  }
  for (const step of state.steps) {
    println(
      `  ${padEnd(String(step.status), 8)} ${padEnd(step.label, 26)} ${padStart(String(step.progress), 3)}%  ${step.detail}`,
    );
  }
}

/** `services: keycloak up, zulip starting`, or nothing during setup. */
export function servicesLine(services: Record<string, string> | Map<string, string>): string | undefined {
  const pairs = (services instanceof Map ? [...services] : Object.entries(services)).toSorted(([a], [b]) =>
    compareUtf8(a, b),
  );
  if (pairs.length === 0) {
    return undefined;
  }
  return `services: ${pairs.map(([name, state]) => `${name} ${state}`).join(", ")}`;
}
