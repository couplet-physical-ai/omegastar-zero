import { describe, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";

import { MAIN, TempDir } from "./tests/support/omzero.ts";

/**
 * A write end of a FIFO whose only reader is already closed, so the first write the child makes fails with EPIPE.
 * Opening the FIFO read-write first lets the write-only open return at once on Linux.
 */
function closedPipe(dir: TempDir): number {
  const path = join(dir.path, "out");
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  const reader = openSync(path, "r+");
  const writer = openSync(path, "w");
  closeSync(reader);
  return writer;
}

interface Ended {
  code: number | null;
  signal: string | number | null;
  /** What the stream that was not sent into the closed pipe printed. */
  other: string;
}

/** Runs `cmd` with stdout or stderr sent into a closed pipe and the other stream captured. */
async function intoClosedPipe(cmd: string[], closed: "stdout" | "stderr"): Promise<Ended> {
  using dir = new TempDir();
  const writer = closedPipe(dir);
  const child = Bun.spawn(cmd, {
    env: { ...process.env, HOME: dir.path, XDG_CONFIG_HOME: dir.path },
    stdin: "ignore",
    stdout: closed === "stdout" ? writer : "pipe",
    stderr: closed === "stderr" ? writer : "pipe",
  });
  closeSync(writer);
  const captured = closed === "stdout" ? child.stderr : child.stdout;
  const other = captured instanceof ReadableStream ? await new Response(captured).text() : "";
  await child.exited;
  return { code: child.exitCode, signal: child.signalCode, other };
}

/** The `omzero` command line, or the build `OMZERO_TEST_BIN` names. */
function omzero(args: string[]): string[] {
  const bin = process.env.OMZERO_TEST_BIN;
  return bin ? [bin, ...args] : [process.execPath, MAIN, ...args];
}

describe("cli into a closed pipe", () => {
  test("help into a closed pipe exits 0 and prints nothing on stderr", async () => {
    const run = await intoClosedPipe(omzero(["--help"]), "stdout");
    expect(run.signal).toBeNull();
    expect(run.code).toBe(0);
    expect(run.other).toBe("");
  });

  test("a usage error with stderr into a closed pipe keeps exit code 2", async () => {
    const run = await intoClosedPipe(omzero(["--no-such-flag"]), "stderr");
    expect(run.signal).toBeNull();
    expect(run.code).toBe(2);
    expect(run.other).toBe("");
  });

  test("the write error stays quiet when the process runs on after the help is written", async () => {
    // Bun reports the failed write on a later turn of the event loop, so the process yields once before it exits.
    const entry = join(import.meta.dir, "index.ts");
    const script =
      `import { runCli } from ${JSON.stringify(entry)};\n` +
      "const code = await runCli([\"--help\"]);\n" +
      "await new Promise((resolve) => setImmediate(resolve));\n" +
      "process.exit(code);\n";
    const run = await intoClosedPipe([process.execPath, "-e", script], "stdout");
    expect(run.signal).toBeNull();
    expect(run.code).toBe(0);
    expect(run.other).toBe("");
  });
});
