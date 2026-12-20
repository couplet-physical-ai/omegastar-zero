//! Runs a runtime's command line tool with a time limit, optional standard input and errors that never
//! show its arguments.

import { basename } from "node:path";

import { RuntimeError } from "./error.ts";

/// What a finished command printed and how it exited.
export class Output {
  /// The exit code; `undefined` when a signal ended the command.
  code: number | undefined;
  stdout: Uint8Array;
  stderr: Uint8Array;

  constructor(fields: { code: number | undefined; stdout: Uint8Array; stderr: Uint8Array }) {
    this.code = fields.code;
    this.stdout = fields.stdout;
    this.stderr = fields.stderr;
  }

  success(): boolean {
    return this.code === 0;
  }

  /// Standard output as trimmed text.
  text(): string {
    return lossy(this.stdout).trim();
  }
}

/// `String::from_utf8_lossy`: invalid sequences become U+FFFD and a byte order mark is kept.
export function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// `Path::file_name`: the last component, or `undefined` for `/`, `.`, `..` and the empty path.
function fileName(program: string): string | undefined {
  const name = basename(program);
  return name === "" || name === "." || name === ".." ? undefined : name;
}

/// `program subcommand`, the way errors name a command; `k3s kubectl subcommand` for K3s's bundled tools.
export function label(program: string, argv: readonly string[]): string {
  const name = fileName(program) ?? "command";
  const words = argv.filter((arg) => !arg.startsWith("-"));
  const tool = words[0];
  if (tool === undefined) {
    return name;
  }
  if (tool === "kubectl" || tool === "crictl") {
    const sub = words[1];
    return sub === undefined ? `${name} ${tool}` : `${name} ${tool} ${sub}`;
  }
  return `${name} ${tool}`;
}

/// What a container wrote, every line of it: `logs` asks the runtime for the lines it wants.
export function logText(stdout: Uint8Array, stderr: Uint8Array): string {
  const both = new Uint8Array(stdout.length + stderr.length);
  both.set(stdout, 0);
  both.set(stderr, stdout.length);
  return lossy(both).trim();
}

/// The last 12 lines of `bytes`.
export function tail(bytes: Uint8Array): string {
  const lines = lossy(bytes).trim().split(/\r?\n/);
  const skip = Math.max(lines.length - 12, 0);
  return lines.slice(skip).join("\n");
}

/// Runs `program args`, feeding `input` to its standard input, and returns what it printed whatever its exit code.
/// When `limitMs` passes first, Bun kills the command (SIGKILL, as tokio's `kill_on_drop`) and the call fails.
/// An aborted `options.signal` does what dropping the Rust future did (a caller's own `tokio::time::timeout`): Bun
/// kills the command and the call rejects with the signal's reason.
export async function output(
  program: string,
  argv: readonly string[],
  input: Uint8Array | undefined,
  limitMs: number,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<Output> {
  const { signal } = options;
  signal?.throwIfAborted();
  const command = label(program, argv);
  const started = performance.now();
  let child: Bun.Subprocess<Uint8Array | "ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([program, ...argv], {
      stdin: input ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: limitMs,
      killSignal: "SIGKILL",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (source) {
    throw new RuntimeError({ kind: "Spawn", command, source });
  }
  const printed = Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).bytes()]);
  await child.exited;
  // A timeout or abort kills the child. Return immediately, as a dropped Rust future did.
  // Do not wait for a grandchild that may still hold the pipes open.
  const timedOut = child.signalCode === "SIGKILL" && performance.now() - started >= limitMs;
  if (signal?.aborted === true || timedOut) {
    printed.catch(() => undefined);
    void child.stdout.cancel().catch(() => undefined);
    void child.stderr.cancel().catch(() => undefined);
    if (signal?.aborted === true) throw signal.reason;
    throw new RuntimeError({ kind: "Timeout", command, seconds: Math.floor(limitMs / 1000) });
  }
  const [stdout, stderr] = await printed;
  return new Output({ code: child.exitCode ?? undefined, stdout, stderr });
}

/// Like `output`, failing on a non-zero exit with the end of standard error.
export async function run(
  program: string,
  argv: readonly string[],
  input: Uint8Array | undefined,
  limitMs: number,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<string> {
  const out = await output(program, argv, input, limitMs, options);
  if (out.success()) {
    return out.text();
  }
  throw new RuntimeError({ kind: "Failed", command: label(program, argv), output: tail(out.stderr) });
}

/// Owned arguments from string slices.
export function args(parts: Iterable<string>): string[] {
  return [...parts];
}
