//! `omzero pair`: prints the pairing code of the server on this machine while it is in setup.

import { Config, DEFAULT_PATH } from "../core/index.ts";
import { withContext } from "./errors.ts";

/** The server config: `OMZ_CONFIG`, or the installed path. */
export function config(): Config {
  const path = process.env.OMZ_CONFIG ?? DEFAULT_PATH;
  return withContext(`loading ${path}`, () => Config.load(path));
}

export async function run(): Promise<void> {
  // The setup module is heavier than the CLI's base, so only `omzero pair` loads it.
  const { pairing } = await import("../modules/setup/index.ts");
  const loaded = config();
  const code = withContext(
    "no pairing code: run as root on the server, while setup is not complete (see `omzero status`)",
    () => pairing.load(loaded.dataDir),
  );
  process.stdout.write(`${pairing.PairingCode.encode(code)}\n`);
  process.stderr.write(`In a browser: ${pairing.PairingCode.installUrl(code)}\n`);
}
