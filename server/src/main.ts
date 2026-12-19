//! `omzero`: the Omegastar Zero daemon, installer and client in one command.
//!
//! This entry only routes. `--version` and `version` answer at once; `serve` loads the server; everything
//! else (every client command, `--help` and every usage error) goes to the CLI, which reproduces clap's
//! parsing and messages. Nothing heavy is imported up front, so client commands start fast.
//!
//! Logging: `core/log.ts` reads `RUST_LOG` (or `OMZ_LOG`); without it the level is `info`, as the Rust
//! build's default filter `info,rustls_platform_verifier=off` was.

import { VERSION } from "./core/version.ts";

/// What one command line asks for.
export type Route =
  | { kind: "version" }
  | { kind: "serve"; config: string }
  | { kind: "cli" };

/// The flags clap accepted anywhere on the line (`#[arg(global = true)]`).
const GLOBAL_FLAGS = new Set(["--json", "--local"]);

/// Picks the route the way clap parsed the line. Anything this does not recognise for certain goes to the
/// CLI, so usage errors keep clap's exact text and exit code.
export function route(argv: readonly string[], env: Record<string, string | undefined>, defaultPath: string): Route {
  const seen = new Set<string>();
  /// A global flag once is fine; twice is clap's "cannot be used multiple times", which the CLI reports.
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
