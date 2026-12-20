//! `omzero status`: the daemon and setup state of the server on this machine.

import { spawnSync } from "node:child_process";

import { client as setupClient, pairing, tls as setupTls } from "../modules/setup/index.ts";
import { context } from "./errors.ts";
import { type View, follow, requireRoot } from "./install.ts";
import { compareUtf8 } from "../core/json.ts";
import { loadServerConfig } from "./pair.ts";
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
  const loaded = await loadServerConfig();
  if (args.watch) {
    requireRoot();
    const view: View = args.plain ? "Plain" : "Screen";
    return follow(loaded, view);
  }
  await show(loaded.listen.port, {
    serviceState,
    load: () => pairing.load(loaded.dataDir),
    fingerprint: () => {
      try {
        return fingerprint(loaded);
      } catch (error) {
        // No certificate where the server keeps it: there is no server here, and the file name helps nobody.
        // oxlint-disable-next-line preserve-caught-error -- a cause would print the ENOENT text after the advice
        if (notThere(error)) throw new Error(NOT_HERE);
        throw context(NOT_HERE, error);
      }
    },
    health: (base, pinned) => health(pinnedClient(pinned), base),
    fetchState: (base, pinned, token) => fetchState(pinnedClient(pinned), base, token),
  });
}

/** What `omzero status` reads: this machine's service, pairing file and certificate, and the local server. */
export interface Sources {
  serviceState(): string;
  load(): pairing.PairingCode;
  fingerprint(): string;
  health(base: string, pinned: string): ReturnType<typeof health>;
  fetchState(base: string, pinned: string, token: string | undefined): ReturnType<typeof fetchState>;
  sleep?: (ms: number) => Promise<unknown>;
}

/** The status lines of the server listening on `port`, from `from`. */
export async function show(port: number, from: Sources): Promise<void> {
  println(`service:  ${from.serviceState()}`);
  let code = loadCode(from.load);
  const pinned: string = code !== undefined ? code.f : from.fingerprint();
  const base = `https://127.0.0.1:${port}`;
  const answer = await from.health(base, pinned);
  println(`server:   ${base} (version ${answer.version}, fingerprint ${pinned})`);
  println(`mode:     ${answer.mode}`);
  const line = servicesLine(answer.services ?? {});
  if (line !== undefined) {
    println(line);
  }
  if (answer.mode !== "setup") {
    return;
  }
  // A server that just started answers before it writes its pairing code: read it again, so the code is shown.
  code ??= await codeOnceWritten(from.load, 100, 30, from.sleep);
  const state = await from.fetchState(base, pinned, code?.t);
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

/** The pairing code in the data dir, or nothing when it is not there (yet). */
export function loadCode<T>(load: () => T): T | undefined {
  try {
    return load();
  } catch {
    return undefined;
  }
}

/** Whether `error`, or what it wraps, says the file is not there (ENOENT); not for a file that cannot be read. */
export function notThere(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 5 && typeof at === "object" && at !== null; depth++) {
    if ((at as { code?: unknown }).code === "ENOENT") return true;
    const wrapped = at as { cause?: unknown; variant?: { source?: unknown } };
    at = wrapped.variant?.source ?? wrapped.cause;
  }
  return false;
}

/**
 * The pairing code of a server in setup mode that answered before writing it.
 * While the file is not there (ENOENT), it is read again up to `tries` times, `pause` ms apart.
 * Setup always writes one, so the wait ends soon.
 * Any other error answers at once, as before: a file this user cannot read, for one.
 */
export async function codeOnceWritten<T>(
  load: () => T,
  pause = 100,
  tries = 30,
  sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
): Promise<T | undefined> {
  for (let i = 0; i < tries; i++) {
    try {
      return load();
    } catch (error) {
      if (!notThere(error)) return undefined;
    }
    await sleep(pause);
  }
  return undefined;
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
