//! `omzero pair`: prints the pairing code of the server on this machine while it is in setup.

import type { Config } from "../core/index.ts";
import { DEFAULT_CONFIG_PATH } from "./commands.ts";
import { withContext } from "./errors.ts";

/**
 * The server config: `OMZ_CONFIG`, or the installed path.
 * The core loads on the first call, so commands that never read the server config start faster.
 */
export async function loadServerConfig(): Promise<Config> {
  const path = process.env.OMZ_CONFIG ?? DEFAULT_CONFIG_PATH;
  const { Config } = await import("../core/index.ts");
  return withContext(`loading ${path}`, () => Config.load(path));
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
