//! `omzero pair`: prints the pairing code of the server on this machine while it is in setup.

import type { Config } from "../core/index.ts";
import { DEFAULT_CONFIG_PATH } from "./commands.ts";
import { chain, withContext } from "./errors.ts";

/**
 * The server config: `OMZ_CONFIG`, or the installed path.
 * The core loads on the first call, so commands that never read the server config start faster.
 */
export async function loadServerConfig(): Promise<Config> {
  const path = process.env.OMZ_CONFIG ?? DEFAULT_CONFIG_PATH;
  const { Config } = await import("../core/index.ts");
  return withContext(`loading ${path}`, () => Config.load(path));
}

/** Whether `error`, or what it wraps, is a file this user may not read (EACCES, EPERM). */
export function deniedFile(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 6 && typeof at === "object" && at !== null; depth++) {
    const code = (at as { code?: unknown }).code;
    if (code === "EACCES" || code === "EPERM") return true;
    const wrapped = at as { cause?: unknown; variant?: { source?: unknown }; source?: unknown };
    at = wrapped.variant?.source ?? wrapped.cause ?? wrapped.source;
  }
  return /permission denied/i.test(chain(error));
}

/**
 * Runs `f`, a command that reads the server's own files on this machine. When this user may not read them, the error
 * says to run the command as root, instead of a file system message.
 */
export async function asRoot<T>(command: string, f: () => Promise<T>, root = process.getuid?.() === 0): Promise<T> {
  try {
    return await f();
  } catch (error) {
    if (!root && deniedFile(error)) {
      // The file system's words are left out on purpose: the person needs only the command to run.
      // oxlint-disable-next-line preserve-caught-error -- a cause would print the EACCES text again after the advice
      throw new Error(`only root may read the server's files on this machine: run \`sudo omzero ${command}\``);
    }
    throw error;
  }
}

export async function run(): Promise<void> {
  // The setup module is heavier than the CLI's base, so only `omzero pair` loads it.
  const { pairing } = await import("../modules/setup/index.ts");
  const loaded = await loadServerConfig();
  const code = withContext(
    "no pairing code: run as root on the server, while setup is not complete (see `omzero status`)",
    () => pairing.load(loaded.dataDir),
  );
  process.stdout.write(`${pairing.PairingCode.encode(code)}\n`);
  process.stderr.write(`In a browser: ${pairing.PairingCode.installUrl(code)}\n`);
}
