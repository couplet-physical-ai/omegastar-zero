// Tests command-line behavior against the Rust `omzero` binary.
// `capture.sh` records its help, version, and usage-error cases.
// `runCli` must match exit codes, streams, parse results, help selection, version bytes, and wording.
// Parse tests for install, server, and update commands must match their clap values.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { type CommandDef, ParseError, tryParse } from "./argv.ts";
import {
  type Cli,
  CLI,
  INSTALL_ARGS,
  installArgs,
  parseCli,
  SERVER_COMMANDS,
  serverCommand,
  UPDATE_COMMANDS,
  updateCommand,
  VERSION,
} from "./commands.ts";
import { runCli } from "./index.ts";

interface GoldenCase {
  argv: string[];
  env: Record<string, string>;
  tty: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

const golden = JSON.parse(readFileSync(join(import.meta.dir, "testdata/help/golden.json"), "utf8")) as {
  oracle: string;
  cases: GoldenCase[];
};

function caseName(c: GoldenCase): string {
  const env = Object.entries(c.env)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${c.tty ? "[tty] " : ""}${env === "" ? "" : `${env} `}omzero ${c.argv.join(" ")}`;
}

async function run(argv: readonly string[], env: Record<string, string>, tty: boolean) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: { write: (text) => void (stdout += text), isTerminal: tty },
    stderr: { write: (text) => void (stderr += text), isTerminal: tty },
    env: { HOME: "/nonexistent", PATH: "/usr/bin:/bin", ...env },
  });
  return { code, stdout, stderr };
}

/** The command a help screen is about, from its usage line: `omzero account show`. */
function screen(text: string): string | undefined {
  return /Usage: ([a-z][\w-]*(?: [a-z][\w-]*)*)/.exec(stripVTControlCharacters(text))?.[1];
}


/** Help on standard error without an error line: clap's answer to a missing subcommand. */
function helpOnError(c: GoldenCase): boolean {
  const text = stripVTControlCharacters(c.stderr);
  return c.code !== 0 && text.includes("Usage:") && !text.startsWith("error");
}

describe("help, version and usage errors behave as in the Rust omzero", () => {
  test("the recording covers every command", () => {
    expect(golden.cases.length).toBeGreaterThan(700);
    const helped = new Set(
      golden.cases.filter((c) => c.argv.at(-1) === "--help" && Object.keys(c.env).length === 0).map((c) => c.argv.join(" ")),
    );
    for (const path of commandPaths(CLI)) {
      if (ADDED_SINCE_V025.has(path.join(" "))) continue;
      expect(helped.has([...path, "--help"].join(" "))).toBe(true);
    }
  });

  for (const c of golden.cases) {
    test(caseName(c), async () => {
      const got = await run(c.argv, c.env, c.tty);
      // Accepted or refused, and the exit code: 0 for help and the version, 2 for a usage error.
      expect(got.code).toBe(c.code);
      // The stream: help and the version on standard output only, refusals on standard error only.
      expect(got.stdout === "").toBe(c.stdout === "");
      expect(got.stderr === "").toBe(c.stderr === "");
      if (c.stdout === `${golden.oracle}\n`) {
        // The version line the updater of v0.2.5 reads, byte for byte.
        expect(got.stdout).toBe(`omzero ${VERSION}\n`);
      } else if (c.code === 0) {
        expect(screen(got.stdout)).toBe(screen(c.stdout));
      } else if (helpOnError(c)) {
        expect(screen(got.stderr)).toBe(screen(c.stderr));
      } else {
        // An error line, or commander's help on standard error where a subcommand is missing.
        expect(got.stderr).toMatch(/^(error: |Usage: )/);
      }
    });
  }
});

/** Every command path of the tree (the root is `[]`), hidden ones included. */
/// Commands v0.2.5 did not have, so its recording has no help for them.
const ADDED_SINCE_V025 = new Set(["server google-lock-off", "logout", "setup retry", "uninstall"]);

function commandPaths(def: CommandDef, prefix: string[] = []): string[][] {
  const out = [prefix];
  for (const sub of def.subcommands ?? []) out.push(...commandPaths(sub, [...prefix, sub.name]));
  return out;
}

function refused(argv: readonly string[], env: Record<string, string> = {}): ParseError {
  try {
    parseCli(argv, env);
  } catch (error) {
    if (error instanceof ParseError) return error;
    throw error;
  }
  throw new Error(`parsed: ${argv.join(" ")}`);
}

describe("install.rs: the environment file carries the public IP and the K3s settings", () => {
  // `#[derive(Parser)] struct Cli { #[command(flatten)] args: Args }` named `install`.
  const def: CommandDef = { name: "install", args: INSTALL_ARGS, groups: [{ id: "Args", args: INSTALL_ARGS.map((a) => a.id), multiple: true }] };
  const parse = (line: string[]) => installArgs(tryParse(def, line, {}));

  test("parses", async () => {
    expect(parse([])).toEqual({ yes: false, watch: false, plain: false, noFollow: false });
    expect(parse(["--yes", "--no-follow"]).noFollow).toBe(true);
    expect(parse(["--public-ip", "203.0.113.7"]).publicIp).toBe("203.0.113.7");
    const all = parse(["--public-ip", "203.0.113.7", "--k3s-config", "/srv/k3s.yaml", "--namespace", "team"]);
    expect(all).toEqual({
      publicIp: "203.0.113.7",
      k3sConfig: "/srv/k3s.yaml",
      namespace: "team",
      yes: false,
      watch: false,
      plain: false,
      noFollow: false,
    });
    expect(parse(["--namespace", "team"]).namespace).toBe("team");
    expect(() => parse(["--runtime", "k3s"])).toThrow(ParseError);
    const install = await import("./install.ts");
    expect(install.envFile(parse([]))).toBeUndefined();
    expect(install.envFile(parse(["--public-ip", "203.0.113.7"]))).toBe("OMZ_PUBLIC_IP=203.0.113.7\n");
    expect(install.envFile(all)).toBe("OMZ_PUBLIC_IP=203.0.113.7\nOMZ_K3S_CONFIG=/srv/k3s.yaml\nOMZ_NAMESPACE=team\n");
    expect(install.envFile(parse(["--namespace", "team"]))).toBe("OMZ_NAMESPACE=team\n");
  });

  test("ports and addresses as clap and Rust's IpAddr take them", () => {
    expect(parse(["--port", "7443"]).port).toBe(7443);
    expect(parse(["--port=+80"]).port).toBe(80);
    expect(parse(["--public-ip", "2001:db8::1"]).publicIp).toBe("2001:db8::1");
    expect(parse(["--public-ip", "::ffff:1.2.3.4"]).publicIp).toBe("::ffff:1.2.3.4");
    for (const bad of [["--port", "65536"], ["--port", "-1"], ["--public-ip", "01.2.3.4"], ["--public-ip", "fe80::1%eth0"]]) {
      expect(() => parse(bad)).toThrow(ParseError);
    }
  });
});

/** server_cmd.ts, unless its imports are not all merged yet. */
const serverCmd = await import("./server_cmd.ts");

describe("server_cmd.rs", () => {
  // `#[derive(Parser)] struct Server { #[command(subcommand)] command: ServerCommand }`.
  const def: CommandDef = { name: "server", ...SERVER_COMMANDS };
  const parse = (argv: string[]) => serverCommand(tryParse(def, argv.slice(1), {}));

  test("other server operations go to the generated commands", () => {
    const parsed = parse(["server", "runtime", "logs", "zulip", "--lines", "5"]);
    expect(parsed).toEqual({ kind: "Api", value: ["runtime", "logs", "zulip", "--lines", "5"] });
    expect(parse(["server", "hostnames", "list"])).toEqual({ kind: "Hostnames", command: { kind: "List" } });
    expect(parseCli(["server", "runtime", "logs", "zulip", "--lines", "5"]).command).toEqual({ kind: "Server", command: parsed });
    if (parsed.kind !== "Api") throw new Error("not an API operation");
    expect(serverCmd.apiWords(parsed.value)).toEqual(["server", "runtime", "logs", "zulip", "--lines", "5"]);
    expect(() => serverCmd.toRequest(parsed)).toThrow();
    expect(serverCmd.waitFor(parsed)).toBeUndefined();
  });

  test("rotating the pinned certificate is one POST that says who must pair again", () => {
    const parsed = parse(["server", "certificate", "rotate-pinned"]);
    expect(parsed).toEqual({ kind: "Certificate", command: { kind: "RotatePinned" } });
    const request = serverCmd.toRequest(parsed);
    expect([request.method, request.uri, request.body]).toEqual(["POST", "/api/v1/server/certificate/pinned/rotate", null]);
    expect(serverCmd.waitFor(parsed)).toBeUndefined();
    expect(serverCmd.failure(parsed, { status: "error" })).toBeUndefined();
  });

  test("domain set takes its defaults and refuses --no-meetings with --meetings", () => {
    expect(parse(["server", "domain", "set", "work.example.com", "--skip-checks"])).toEqual({
      kind: "Domain",
      command: {
        kind: "Set",
        domain: "work.example.com",
        skipChecks: true,
        noMeetings: false,
        meetings: false,
        noWait: false,
        timeout: 180,
      },
    });
    expect(() => parse(["server", "domain", "set", "w", "--no-meetings", "--meetings"])).toThrow(ParseError);
    expect(parse(["server", "google", "set", "--client-id", "id"])).toEqual({
      kind: "Google",
      command: { kind: "Set", clientId: "id", clientSecret: undefined },
    });
  });
});

describe("update_cmd.rs: each command sends its operation", () => {
  // `#[derive(Parser)] struct Cli { #[command(subcommand)] command: UpdateCommand }` named `update`.
  const def: CommandDef = { name: "update", subcommands: UPDATE_COMMANDS, subcommandRequired: true };
  const parse = (words: string[]) => updateCommand(tryParse(def, words, {}));

  test("parses", async () => {
    expect(parse(["status"])).toEqual({ kind: "Status" });
    expect(parse(["check"])).toEqual({ kind: "Check" });
    expect(parse(["apply"])).toEqual({ kind: "Apply", version: undefined, noWait: false, timeout: 900 });
    expect(parse(["settings"])).toEqual({ kind: "Settings", command: undefined });
    expect(parse(["settings", "set", "--window", "04:00"])).toEqual({
      kind: "Settings",
      command: { kind: "Set", check: undefined, checkEveryHours: undefined, autoInstall: undefined, window: "04:00" },
    });
    expect(parse(["apply", "--version", "0.2.5", "--no-wait"])).toEqual({
      kind: "Apply",
      version: "0.2.5",
      noWait: true,
      timeout: 900,
    });
    const set = parse(["settings", "set", "--auto-install", "on", "--check-every-hours", "12"]);
    expect(set).toEqual({
      kind: "Settings",
      command: { kind: "Set", check: undefined, checkEveryHours: 12, autoInstall: true, window: undefined },
    });
    expect(parse(["settings", "set", "--check", "off"])).toMatchObject({ command: { check: false } });
    expect(parse(["settings", "set", "--check", "no"])).toMatchObject({ command: { check: false } });
    expect(parse(["settings", "set", "--check", "YES"])).toMatchObject({ command: { check: true } });
    expect(() => tryParse(def, ["settings", "set", "--check-every-hours", "25"], {})).toThrow(ParseError);
    expect(() => tryParse(def, ["settings", "set", "--check-every-hours", "0"], {})).toThrow(ParseError);

    const update = await import("./update_cmd.ts");
    const sent = (words: string[]) => {
      const request = update.toRequest(parse(words));
      // `Payload::Json(body)`; nothing for a form or no body.
      const payload = request.body as { kind?: string; value?: unknown } | undefined;
      const body = payload?.kind === "Json" ? payload.value : undefined;
      return { route: `${request.method} ${request.uri}`, body };
    };
    expect(sent(["status"]).route).toBe("GET /api/v1/server/update");
    expect(sent(["check"]).route).toBe("POST /api/v1/server/update/check");
    expect(sent(["apply"]).route).toBe("POST /api/v1/server/update/apply");
    expect(sent(["settings"]).route).toBe("GET /api/v1/server/update/settings");
    expect(sent(["settings", "set", "--window", "04:00"]).route).toBe("PATCH /api/v1/server/update/settings");
    expect(sent(["apply", "--version", "0.2.5", "--no-wait"]).body).toEqual({ version: "0.2.5" });
    expect(sent(["settings", "set", "--auto-install", "on", "--check-every-hours", "12"]).body).toEqual({
      auto_install: true,
      check_every_hours: 12,
    });
    expect(sent(["settings", "set", "--check", "off"]).body).toEqual({ check: false });
  });
});

function base(command: Cli["command"], json = false, local = false): Cli {
  return { json, local, command };
}

describe("the whole command line", () => {
  test("--json and --local are global: before or after the subcommand, at any level", () => {
    const show = { kind: "Account", command: { kind: "Show" } } as const;
    expect(parseCli(["account", "show"])).toEqual(base(show));
    expect(parseCli(["--json", "account", "show"])).toEqual(base(show, true));
    expect(parseCli(["account", "--json", "show"])).toEqual(base(show, true));
    expect(parseCli(["account", "show", "--json"])).toEqual(base(show, true));
    expect(parseCli(["--local", "account", "show", "--json"])).toEqual(base(show, true, true));
    expect(parseCli(["account", "--local", "--json", "show"])).toEqual(base(show, true, true));
    expect(refused(["account", "--json", "--json", "show"]).code).toBe("commander.repeatedOption");
  });

  test("unknown words are generated API commands, flags after them included", () => {
    expect(parseCli(["tasks", "list", "--json"])).toEqual(base({ kind: "Dynamic", value: ["tasks", "list", "--json"] }));
    expect(parseCli(["--json", "tasks", "list"])).toEqual(base({ kind: "Dynamic", value: ["tasks", "list"] }, true));
    expect(parseCli(["--", "login"])).toEqual(base({ kind: "Dynamic", value: ["login"] }));
    expect(parseCli(["server", "runtime", "show"]).command).toEqual({
      kind: "Server",
      command: { kind: "Api", value: ["runtime", "show"] },
    });
  });

  test("serve: --config from the flag, OMZ_CONFIG, or the default", () => {
    expect(parseCli(["serve"]).command).toEqual({ kind: "Serve", config: "/etc/omegastar-zero/server.toml" });
    expect(parseCli(["serve"], { OMZ_CONFIG: "/srv/a.toml" }).command).toEqual({ kind: "Serve", config: "/srv/a.toml" });
    expect(parseCli(["serve", "--config=/b.toml"], { OMZ_CONFIG: "/srv/a.toml" }).command).toEqual({
      kind: "Serve",
      config: "/b.toml",
    });
    expect(refused(["serve"], { OMZ_CONFIG: "" }).code).toBe("commander.invalidArgument");
  });

  test("login: the server as an argument or --url, passwords from the environment", () => {
    expect(parseCli(["login", "https://w.example", "--email", "a@b"], { OMZ_PASSWORD: "pw" }).command).toEqual({
      kind: "Login",
      value: {
        target: "https://w.example",
        url: undefined,
        fingerprint: undefined,
        yes: false,
        email: "a@b",
        password: "pw",
        newPassword: undefined,
        passkey: false,
        google: false,
        profile: undefined,
      },
    });
    expect(parseCli(["login", "--url=u", "--passkey", "--password", "x"], { OMZ_PASSWORD: "pw" }).command).toMatchObject({
      value: { url: "u", passkey: true, password: "x" },
    });
    expect(parseCli(["login", "--google", "--", "-x"]).command).toMatchObject({ value: { target: "-x", google: true } });
    expect(refused(["login", "--passkey"]).code).toBe("commander.missingMandatoryOptionValue");
    expect(refused(["login", "u", "--url", "v", "--passkey"]).code).toBe("commander.conflictingOption");
    expect(refused(["login", "u", "--google", "--email", "e"]).code).toBe("commander.conflictingOption");
    // An environment value counts as given, so it conflicts too.
    expect(refused(["account", "password", "--remove"], { OMZ_PASSWORD: "pw" }).code).toBe("commander.conflictingOption");
  });

  test("every other command", () => {
    const cases: [string[], Cli["command"]][] = [
      [["version"], { kind: "Version" }],
      [["pair"], { kind: "Pair" }],
      [["status", "--watch"], { kind: "Status", value: { watch: true, plain: false } }],
      [["mcp"], { kind: "Mcp" }],
      [["mcp", "config"], { kind: "Mcp", action: { kind: "Config" } }],
      [["self-update", "--check"], { kind: "SelfUpdate", value: { check: true } }],
      [["update-finish", "--job", "/var/lib/job.json"], { kind: "UpdateFinish", job: "/var/lib/job.json" }],
      [
        ["api", "POST", "/api/x", "--file", "a=@b", "--field", "n=v", "--file=c=@d"],
        { kind: "Api", method: "POST", path: "/api/x", data: undefined, file: ["a=@b", "c=@d"], field: ["n=v"] },
      ],
      [["api", "GET", "/x", "--data", "{}"], { kind: "Api", method: "GET", path: "/x", data: "{}", file: [], field: [] }],
      [["profile", "show"], { kind: "Profile", command: { kind: "Show", name: undefined } }],
      [["profile", "use", "work"], { kind: "Profile", command: { kind: "Use", name: "work" } }],
      [
        ["account", "passkeys", "rename", "id1", "Work laptop"],
        { kind: "Account", command: { kind: "Passkeys", command: { kind: "Rename", id: "id1", label: "Work laptop" } } },
      ],
      [
        ["account", "password", "--new", "n"],
        { kind: "Account", command: { kind: "Password", value: { remove: false, current: undefined, new: "n" } } },
      ],
      [
        ["admin", "reset-password", "a@b", "--permanent"],
        { kind: "Admin", command: { kind: "ResetPassword", email: "a@b", password: undefined, permanent: true } },
      ],
      [["setup", "status"], { kind: "Setup", command: { kind: "Status", wait: false, timeout: 1800 } }],
      [["setup", "retry", "zulip"], { kind: "Setup", command: { kind: "Retry", step: "zulip" } }],
      [
        ["setup", "domain", "--skip"],
        { kind: "Setup", command: { kind: "Domain", value: { domain: undefined, skip: true, noMeetings: false } } },
      ],
      [
        ["setup", "sso", "--google-client-id", "i", "--google-client-secret", "s"],
        { kind: "Setup", command: { kind: "Sso", value: { googleClientId: "i", googleClientSecret: "s", skip: false } } },
      ],
      [["modules", "logs", "chat"], { kind: "Modules", command: { kind: "Logs", id: "chat", lines: 200 } }],
      [["modules", "logs", "chat", "--lines=+5"], { kind: "Modules", command: { kind: "Logs", id: "chat", lines: 5 } }],
      [
        ["modules", "update", "chat", "./omz-module.json"],
        { kind: "Modules", command: { kind: "Update", id: "chat", source: "./omz-module.json" } },
      ],
      [
        ["server", "hostnames", "set", "erp", "--prefix", "erp", "--upstream", "10.0.0.5:8080", "--port", "7446"],
        {
          kind: "Server",
          command: {
            kind: "Hostnames",
            command: { kind: "Set", service: "erp", prefix: "erp", upstream: "10.0.0.5:8080", port: 7446 },
          },
        },
      ],
    ];
    for (const [argv, command] of cases) expect(parseCli(argv).command).toEqual(command);
    expect(
      parseCli(["setup", "sso", "--google-client-id", "i"], { OMZ_GOOGLE_CLIENT_SECRET: "s" }).command,
    ).toMatchObject({ command: { value: { googleClientSecret: "s" } } });
    expect(refused(["setup", "retry"]).code).toBe("commander.missingArgument");
  });
});

describe("the glue around commander keeps clap's behaviour", () => {
  test("a subcommand's --version is its own option, not the root's", () => {
    expect(parseCli(["server", "update", "apply", "--version", "0.3.0", "--no-wait"]).command).toEqual({
      kind: "Server",
      command: { kind: "Update", command: { kind: "Apply", version: "0.3.0", noWait: true, timeout: 900 } },
    });
  });

  test("--no-x flags are plain flags, false unless given", () => {
    expect(parseCli(["server", "domain", "check", "d"]).command).toMatchObject({ command: { command: { noMeetings: false } } });
    expect(parseCli(["server", "domain", "check", "d", "--no-meetings"]).command).toMatchObject({
      command: { command: { noMeetings: true } },
    });
    expect(parseCli(["server", "domain", "set", "d", "--meetings"]).command).toMatchObject({
      command: { command: { noMeetings: false, meetings: true } },
    });
    expect(refused(["setup", "domain", "--skip", "--no-meetings"]).code).toBe("commander.conflictingOption");
  });

  test("an option's value never starts with - unless given with =", () => {
    expect(refused(["login", "u", "--email", "-x"]).code).toBe("commander.optionMissingArgument");
    expect(parseCli(["login", "u", "--email=-x"]).command).toMatchObject({ value: { email: "-x" } });
    expect(refused(["self-update", "--check", "--check"]).code).toBe("commander.repeatedOption");
  });

  test("an error before -h wins, help paths resolve whole, `help help` has a screen", async () => {
    const before = await run(["login", "--nope", "-h"], {}, false);
    expect([before.code, before.stdout, before.stderr.startsWith("error: ")]).toEqual([2, "", true]);
    const deep = await run(["help", "server", "update", "apply"], {}, false);
    expect([deep.code, screen(deep.stdout), deep.stderr]).toEqual([0, "omzero server update apply", ""]);
    const help = await run(["help", "help"], {}, false);
    expect([help.code, screen(help.stdout)]).toEqual([0, "omzero help"]);
    const dashdash = await run(["account", "--", "show"], {}, false);
    expect([dashdash.code, dashdash.stdout]).toEqual([2, ""]);
  });

  test("usage errors exit 2 on standard error, help on standard output exits 0", async () => {
    const typo = await run(["account", "show", "--jsn"], {}, false);
    expect([typo.code, typo.stdout, typo.stderr.includes("--jsn")]).toEqual([2, "", true]);
    const missing = await run(["account"], {}, false);
    expect([missing.code, missing.stdout, screen(missing.stderr)]).toEqual([2, "", "omzero account"]);
    const version = await run(["-V"], {}, false);
    expect([version.code, version.stdout, version.stderr]).toEqual([0, `omzero ${VERSION}\n`, ""]);
  });
});

describe("options people expect point to the environment", () => {
  test("--profile and --url are refused with a hint at OMZ_PROFILE and OMZ_URL", () => {
    for (const line of [["--profile", "work", "status"], ["status", "--profile", "work"]]) {
      const error = refused(line);
      expect(error.exitCode).toBe(2);
      expect(error.stderr).toContain("OMZ_PROFILE=<name>");
    }
    expect(refused(["--url", "https://x.example.com", "status"]).stderr).toContain("OMZ_URL=<url>");
    expect(refused(["--nope", "status"]).stderr).not.toContain("hint:");
  });
});

describe("help says what each command takes", () => {
  test("every option and argument of a built-in command has a description", () => {
    const missing: string[] = [];
    const walk = (def: CommandDef, path: string[]): void => {
      for (const a of def.args ?? []) {
        if ((a.help ?? "") === "") missing.push(`${[...path, def.name].join(" ")} ${a.long === undefined ? a.id : `--${a.long}`}`);
      }
      for (const s of def.subcommands ?? []) walk(s, [...path, def.name]);
    };
    walk(CLI, []);
    expect(missing).toEqual([]);
  });

  test("root help ends with where module commands come from", async () => {
    const root = await run(["--help"], {}, false);
    expect([root.code, root.stderr]).toEqual([0, ""]);
    const commands = root.stdout.indexOf("Commands:");
    expect(commands).toBeGreaterThan(0);
    expect(root.stdout.indexOf("omzero people list")).toBeGreaterThan(commands);
    expect(root.stdout.indexOf("omzero <module> --help")).toBeGreaterThan(commands);
    // Only the root help has it.
    expect((await run(["account", "--help"], {}, false)).stdout).not.toContain("omzero <module> --help");
  });
});

describe("help for a word that is no built-in command", () => {
  test("at the top it points at the module's own help; under a command it stays as it was", async () => {
    const module = await run(["help", "people"], {}, false);
    expect(module.code).toBe(2);
    expect(module.stdout).toBe("");
    expect(module.stderr).toContain("error: unknown command 'people'\nModule commands come from the server: for their help, run `omzero people --help`.");
    const under = await run(["help", "account", "frob"], {}, false);
    expect(under.code).toBe(2);
    expect(under.stderr).not.toContain("Module commands");
  });
});
