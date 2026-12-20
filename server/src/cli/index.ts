// Mirrors Rust's `main`: parse arguments, apply `--local`, run the command, and report errors.
// Command files load on demand.
// Version and generated API commands can start without loading server code.

import { type Io, parse, type Stream } from "./argv.ts";
import { CLI, type Cli, toCli, VERSION } from "./commands.ts";
import { ApiError, chain, find, UsageError } from "./errors.ts";
import type { Output } from "./render.ts";

export type { Io, Stream } from "./argv.ts";

/**
 * Sends help and usage errors to a process stream.
 * If the reader closes the pipe, ignore the stream error.
 * This matches Rust's SIGPIPE behavior and clap's write failure.
 */
function processStream(stream: NodeJS.WriteStream): Stream {
  return {
    write(text) {
      if (stream.listenerCount("error") === 0) stream.on("error", () => undefined);
      stream.write(text);
    },
    isTerminal: stream.isTTY === true,
    ...(stream.isTTY === true ? { columns: stream.columns } : {}),
  };
}

/** The process's own streams and environment. */
function processIo(): Io {
  return { stdout: processStream(process.stdout), stderr: processStream(process.stderr), env: process.env };
}

/**
 * Runs `omzero <argv>` and returns the exit code. `argv` omits the binary name.
 * Help and version go to stdout and exit 0. Usage errors go to stderr and exit 2.
 * Other command errors print `error: …` and exit 1.
 * `io` replaces process streams and environment during parsing, for tests.
 * Commands write to the process streams.
 */
export async function runCli(argv: readonly string[], io: Partial<Io> = {}): Promise<number> {
  const defaults = processIo();
  const streams: Io = {
    stdout: io.stdout ?? defaults.stdout,
    stderr: io.stderr ?? defaults.stderr,
    env: io.env ?? defaults.env,
  };
  const parsed = parse(CLI, argv, streams);
  if ("exit" in parsed) return parsed.exit;
  const cli = toCli(parsed.matches);
  try {
    if (cli.local) (await import("./local.ts")).force();
    return await run(cli, streams.stdout);
  } catch (error) {
    const api = find(error, ApiError);
    streams.stderr.write(`error: ${api !== undefined ? api.display() : chain(error)}\n`);
    return find(error, UsageError) !== undefined ? 2 : 1;
  }
}

/** `run`: one flat arm per command, each a single call. */
async function run(cli: Cli, stdout: Stream): Promise<number> {
  const output: Output = cli.json ? "Json" : "Human";
  const command = cli.command;
  switch (command.kind) {
    case "Serve": {
      // Loading the config (`loading <path>: …`) and serving belong to the server.
      const server = await import("../server/index.ts");
      return await server.serveCommand(command.config);
    }
    case "Version":
      stdout.write(`omzero ${VERSION}\n`);
      break;
    case "Install":
      await (await import("./install.ts")).run(command.value);
      break;
    case "Uninstall":
      return await (await import("./uninstall.ts")).run(command.value);
    case "Pair":
      {
        const pair = await import("./pair.ts");
        await pair.asRoot("pair", () => pair.run());
      }
      break;
    case "Status":
      await (await import("./pair.ts")).asRoot("status", async () => (await import("./status.ts")).run(command.value));
      break;
    case "Mcp": {
      const bridge = await import("./bridge.ts");
      if (command.action === undefined) await bridge.run();
      else stdout.write(bridge.config());
      break;
    }
    case "Login":
      await (await import("./account.ts")).login(command.value);
      break;
    case "Logout":
      await (await import("./account.ts")).logout(command.name);
      break;
    case "Account":
      await (await import("./account.ts")).account(command.command, output);
      break;
    case "Admin":
      await (await import("./admin_cmd.ts")).run(command.command, output);
      break;
    case "Profile":
      (await import("./account.ts")).profile(command.command);
      break;
    case "Setup":
      await (await import("./setup_cmd.ts")).run(command.command, output);
      break;
    case "Api": {
      const dynamic = await import("./dynamic.ts");
      const { Client } = await import("./client.ts");
      const api = dynamic.raw(command.method, command.path, command.data, command.file, command.field);
      const answer = await (await Client.loadFromEnv()).sendAnswer(api, "Best");
      await answer.print(output);
      break;
    }
    case "Modules":
      await (await import("./modules_cmd.ts")).run(command.command, output);
      break;
    case "Server":
      await (await import("./server_cmd.ts")).run(command.command, output);
      break;
    case "SelfUpdate":
      await (await import("./update_cmd.ts")).selfUpdate(command.value);
      break;
    case "UpdateFinish":
      await (await import("./update_cmd.ts")).finish(command.job);
      break;
    case "Dynamic":
      await (await import("./dynamic.ts")).run(command.value, output);
      break;
  }
  return 0;
}
