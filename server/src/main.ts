//! `omzero`: the Omegastar Zero daemon, installer and client in one command.
//!
//! Lazy imports keep simple CLI operations fast. `--version` and `version` return immediately.
//! `serve` loads the server. Other input, including client commands, `--help`, and usage errors, goes to the CLI.
//! Commander parses CLI input and provides the help and usage text.
//!
//! `core/log.ts` reads `RUST_LOG` or `OMZ_LOG`.
//! Without either variable, logging uses `info`, matching the Rust build's `info,rustls_platform_verifier=off` filter.

// `@peculiar/x509`, loaded through tsyringe, requires Reflect metadata before loading.
// Modules importing x509 also import the polyfill. A compiled bundle may evaluate tsyringe earlier.
// The entry loads the polyfill first. It defines `Reflect.metadata` and related APIs.
import "reflect-metadata";
import { VERSION } from "./core/version.ts";

export type Route =
  | { kind: "version" }
  | { kind: "serve"; config: string }
  | { kind: "cli" };

/// Preserve clap's position-independent `--json` and `--local` behavior with `#[arg(global = true)]`.
const GLOBAL_FLAGS = new Set(["--json", "--local"]);

/// Unknown or ambiguous arguments go to the CLI so it can produce the usage text and exit code.
export function route(argv: readonly string[], env: Record<string, string | undefined>, defaultPath: string): Route {
  const seen = new Set<string>();
  /// Duplicate global flags go to the CLI for its usage error.
  const global = (arg: string): boolean | "repeat" => {
    if (!GLOBAL_FLAGS.has(arg)) return false;
    if (seen.has(arg)) return "repeat";
    seen.add(arg);
    return true;
  };

  let index = 0;
  for (; index < argv.length; index += 1) {
    const flag = global(argv[index] ?? "");
    if (flag === "repeat") return { kind: "cli" };
    if (!flag) break;
  }
  const command = argv[index];
  // clap prints the version as soon as it meets `--version`, whatever follows.
  if (command === "--version" || command === "-V") return { kind: "version" };
  if (command === "version") {
    for (const arg of argv.slice(index + 1)) {
      if (global(arg) !== true) return { kind: "cli" };
    }
    return { kind: "version" };
  }
  if (command !== "serve") return { kind: "cli" };

  let config: string | undefined;
  for (index += 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const flag = global(arg);
    if (flag === "repeat") return { kind: "cli" };
    if (flag) continue;
    let value: string | undefined;
    if (arg === "--config") {
      const next = argv[index + 1];
      // clap reads a following `-x` or `--x` as a flag, not as the value; a lone `-` is a value.
      if (next === undefined || (next.startsWith("-") && next !== "-")) return { kind: "cli" };
      value = next;
      index += 1;
    } else if (arg.startsWith("--config=")) {
      value = arg.slice("--config=".length);
    } else {
      return { kind: "cli" };
    }
    // An empty path and a second `--config` are clap errors.
    if (value === "" || config !== undefined) return { kind: "cli" };
    config = value;
  }
  if (config === undefined) {
    const fromEnv = env["OMZ_CONFIG"];
    if (fromEnv === "") return { kind: "cli" };
    config = fromEnv ?? defaultPath;
  }
  return { kind: "serve", config };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // The config module is only worth loading for a line that may be `serve`.
  const defaultPath = argv.includes("serve") ? (await import("./core/config.ts")).DEFAULT_PATH : "";
  const picked = route(argv, process.env, defaultPath);
  if (picked.kind === "version") {
    // A server that binds its own ports runs this on the release it downloaded, as root, before it restarts into it.
    if (process.getuid?.() === 0) {
      const said = await (await import("./lib/update/handover.ts")).keepOldListeners();
      if (said !== undefined) process.stderr.write(`${said}\n`);
    }
    process.stdout.write(`omzero ${VERSION}\n`);
    return;
  }
  let code: number;
  try {
    if (picked.kind === "serve") {
      const { serveCommand } = await import("./server/index.ts");
      code = await serveCommand(picked.config);
    } else {
      const { runCli } = await import("./cli/index.ts");
      code = await runCli(argv);
    }
  } catch (error) {
    process.stderr.write(`error: ${errorText(error)}\n`);
    code = 1;
  }
  process.exit(code);
}

if (import.meta.main) await main();
