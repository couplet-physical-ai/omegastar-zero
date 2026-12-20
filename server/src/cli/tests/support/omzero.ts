// Runs the `omzero` command the way the Rust integration tests ran `CARGO_BIN_EXE_omzero`:
// `bun server/src/main.ts <args>` with a chosen environment, every run bounded by a timeout.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Subprocess } from "bun";

/// `server/`, the bun package root.
export const SERVER_DIR = join(import.meta.dir, "../../../..");

/// The entry point the release binary is compiled from.
export const MAIN = join(SERVER_DIR, "src/main.ts");

/// The command line that starts `omzero`. `OMZERO_TEST_BIN` runs another build instead,
/// for example a compiled binary.
function command(args: readonly string[]): string[] {
  const bin = process.env.OMZERO_TEST_BIN;
  return bin ? [bin, ...args] : [process.execPath, MAIN, ...args];
}

/// `env!("CARGO_PKG_VERSION")`: the version of the `omzero` package.
/**
 * `server.toml` lines naming every service URL setup would otherwise ask K3s for (`endpoints::resolve`), so a test
 * daemon starts on a machine without K3s. Nothing listens there.
 */
export const NO_K3S =
  '[keycloak]\nurl = "http://127.0.0.1:9"\n[vault]\nurl = "http://127.0.0.1:9"\n[zulip]\nurl = "http://127.0.0.1:9"\n' +
  '[runtime]\nkeycloak_health_url = "http://127.0.0.1:9/health/ready"\n';

export function crateVersion(): string {
  const pkg = JSON.parse(readFileSync(join(SERVER_DIR, "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

export interface Env {
  /// Variables to set on top of this process's environment.
  set?: Record<string, string>;
  /// Variables to remove from it (`Command::env_remove`).
  remove?: readonly string[];
}

function environment(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out[key] = value;
  }
  for (const key of env.remove ?? []) delete out[key];
  for (const [key, value] of Object.entries(env.set ?? {})) out[key] = value;
  return out;
}

/// `std::process::Output`. `code` is `None` (null) when a signal ended the process.
export interface Output {
  code: number | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface RunOptions extends Env {
  /// Written to stdin, which is then closed. Without it stdin is empty.
  stdin?: string;
  /// Kills the command after this long (default 60 s).
  timeoutMs?: number;
}

/// `Command::new(omzero).args(args)…output()`, bounded by `timeoutMs`.
export async function omzero(args: readonly string[], options: RunOptions = {}): Promise<Output> {
  const child = Bun.spawn(command(args), {
    env: environment(options),
    stdin: new Blob([options.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
    ]);
    await child.exited;
    return { code: child.exitCode, stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr) };
  } finally {
    clearTimeout(timer);
  }
}

export interface SpawnOptions extends Env {
  /// `Stdio::piped()` for stderr; otherwise it goes nowhere (`Stdio::null()`).
  stderr?: "pipe" | "ignore";
}

/// `Command::new(omzero).args(args).spawn()` for a long-running command such as `serve`.
/// The caller must `kill` it (see [`Running`]).
export function spawnOmzero(
  args: readonly string[],
  options: SpawnOptions = {},
): Subprocess<"ignore", "ignore", "pipe" | "ignore"> {
  return Bun.spawn(command(args), {
    env: environment(options),
    stdin: "ignore",
    stdout: "ignore",
    stderr: options.stderr ?? "ignore",
  });
}

/// Kills the server when the test ends, also when an assertion failed (`impl Drop for Running`).
export class Running implements Disposable {
  constructor(readonly child: Subprocess<"ignore", "ignore", "pipe" | "ignore">) {}

  [Symbol.dispose](): void {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill("SIGKILL");
      } catch (error) {
        process.stderr.write(`cannot kill omzero: ${String(error)}\n`);
      }
    }
  }
}

/// `String::from_utf8(bytes).unwrap()`.
export function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/// `String::from_utf8_lossy(bytes)`.
export function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

/// `{output:?}` for assertion messages.
export function describeOutput(output: Output): string {
  return `Output { status: ${output.code}, stdout: ${JSON.stringify(lossy(output.stdout))}, stderr: ${JSON.stringify(lossy(output.stderr))} }`;
}

/// A port nobody listens on right now (`TcpListener::bind("127.0.0.1:0")` then drop).
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("no port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

/// `tempfile::tempdir()`: a fresh directory, removed by `[Symbol.dispose]`.
export class TempDir implements Disposable {
  readonly path: string;

  constructor() {
    this.path = mkdtempSync(join(tmpdir(), "omzero-test-"));
  }

  [Symbol.dispose](): void {
    rmSync(this.path, { recursive: true, force: true });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
