import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { canonicalOrder, commandArgv, compareStreams, INSTALLATION_MARKERS, detectVersion, loadCases, profileAccess, runCases, serverConfigFacts, type CliOptions } from "./lib/cli.ts";
import { builtinHelpCase, caseCommand, caseKind, compareHelpSurface, errorBodies, hasWords, helpAdditions, parseCliAdded, parseGoldenHelp, statusLines } from "./lib/clisurface.ts";
import type { Finding } from "./lib/report.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const DIR = join(FIXTURES, "cli");
const COMMAND = `'${process.execPath}' '${join(FIXTURES, "fake-omzero.ts")}'`;
const FP = "ab".repeat(32);

function options(extra: Partial<CliOptions> = {}): CliOptions {
  return { command: COMMAND, goldenDir: DIR, server: {}, timeoutSeconds: 20, versions: ["0.2.5"], keepScratch: false, ...extra };
}

describe("cli replay", () => {
  test("cases load inline text, .out/.err files, files and defaults", () => {
    const cases = loadCases(DIR);
    expect(cases.map((c) => c.id)).toEqual(["version", "help", "config", "whoami", "status-no-server", "status", "local-status", "files", "help--cat", "get-missing", "create-invalid", "unknown"]);
    expect(cases[1]?.stdout).toStartWith("Omegastar Zero <version>\n");
    expect(cases[4]?.stderr).toBe("error: no server configured: pair with a server, log in, or set OMZ_URL\n");
    expect(cases[4]?.env).toEqual({ OMZ_URL: null });
    expect(cases[7]?.files).toEqual({ "<home>/data.txt": "built by omzero <version>\n" });
    expect(cases[11]?.stdout).toBe("");
  });

  test("the version is detected; leading assignments are not part of argv", () => {
    expect(detectVersion(COMMAND, 20)).toBe("0.3.0");
    expect(commandArgv(`A=1 ${COMMAND}`)).toEqual([process.execPath, join(FIXTURES, "fake-omzero.ts")]);
    // A relative script path ("bun server/src/main.ts" from the repository root) still works in each case's own cwd.
    const rel = relative(process.cwd(), join(FIXTURES, "fake-omzero.ts"));
    expect(commandArgv(`'${process.execPath}' ${rel} mcp`)).toEqual([process.execPath, join(FIXTURES, "fake-omzero.ts"), "mcp"]);
    expect(detectVersion(`'${process.execPath}' ${rel}`, 20)).toBe("0.3.0");
  });

  test("offline: every case without a server passes, server cases are skipped", () => {
    const s = runCases(loadCases(DIR), options());
    expect(s.findings).toEqual([]);
    expect(s.skipped.map((x) => x.id)).toEqual(["status", "local-status"]);
    expect(s.stats.cases).toBe("12 golden / 12 selected / 10 run / 10 passed / 2 skipped");
  });

  test('requires "no-installation": skipped when a server is installed on the machine', () => {
    const cases = loadCases(DIR).filter((c) => c.id === "help").map((c) => ({ ...c, requires: "no-installation" }));
    // The test brings its own markers, so a server installed on the test machine changes nothing.
    const real = INSTALLATION_MARKERS.splice(0);
    const marker = join(mkdtempSync(join(tmpdir(), "omz-marker-")), "server.toml");
    try {
      INSTALLATION_MARKERS.push(marker);
      expect(runCases(cases, options()).skipped).toEqual([]);
      writeFileSync(marker, "");
      expect(runCases(cases, options()).skipped).toEqual([{ id: "help", reason: `expects no server installed on this machine, but ${marker} exists` }]);
    } finally {
      INSTALLATION_MARKERS.splice(0, INSTALLATION_MARKERS.length, ...real);
    }
  });

  test("with a server: <url>, <api_key> and <fingerprint> filled in and normalized back", () => {
    const server = { url: "https://omz.example.com:8443", apiKey: "omz_k_secret", fingerprint: FP };
    const s = runCases(loadCases(DIR), options({ server, filter: /status$/ }));
    expect(s.findings).toEqual([]);
    expect(s.skipped).toEqual([{ id: "local-status", reason: "needs <server_config> (--server-config: a server on this machine)" }]);
    const local = runCases(loadCases(DIR), options({ server: { ...server, serverConfig: "/etc/x/server.toml" }, filter: /^local-status$/ }));
    expect(local.findings).toEqual([]);
  });

  test("leading NAME=value words of the command reach every case, and a difference is a unified diff", () => {
    const s = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=changed ${COMMAND}`, filter: /^help$/ }));
    expect(s.findings.map((f) => `${f.severity} ${f.class} ${f.field}`)).toEqual(["warning wording stdout (wording)"]);
    expect(s.findings[0]?.diff).toBe(
      [
        "--- golden help.out",
        "+++ actual stdout",
        "@@ -4,5 +4,5 @@",
        " ",
        " Commands:",
        "   status   Show the server's health",
        "-  whoami   Show who you are",
        "+  whoami   Show who you are now",
        "   config   Where the profiles live",
      ].join("\n"),
    );
  });

  test("a wrong exit code and outputs are reported per stream", () => {
    const cases = loadCases(DIR).filter((c) => c.id === "status-no-server");
    const first = cases[0];
    if (first) first.env = { OMZ_URL: "https://127.0.0.1:1" };
    const s = runCases(cases, options());
    expect(s.findings.map((f) => `${f.group[0]} ${f.severity} ${f.field}`)).toEqual([
      "status-no-server: omzero status error exit code",
      "status-no-server: omzero status error stdout",
      "status-no-server: omzero status error stderr",
    ]);
    expect(s.findings[0]).toMatchObject({ golden: 1, actual: 0 });
    expect(s.findings[1]?.message).toBe("a rejected input must print nothing on stdout (the golden prints nothing)");
  });

  test("a missing binary is a failure", () => {
    expect(runCases(loadCases(DIR), options({ command: "/nonexistent/omzero" })).failure).toBe("/nonexistent/omzero does not exist");
  });
});

const line = (f: Finding) => `${f.group[0]?.split(":")[0]} ${f.severity} ${f.class ?? "behaviour"} ${f.field}${f.message !== undefined && f.diff === undefined ? `: ${f.message}` : ""}`;

describe("BEHAVIOUR and WORDING", () => {
  test("each case kind", () => {
    expect(caseKind({ id: "config", args: ["config"], exit: 0 })).toBe("success");
    expect(caseKind({ id: "version--flag", args: ["--version"], exit: 0 })).toBe("version");
    expect(caseKind({ id: "version--json", args: ["--json", "version"], exit: 0 })).toBe("version");
    for (const id of ["help--root", "help-short--x", "help-cmd--x", "help-sub--x", "live-module--people", "live-op--people-get", "live--help-root"]) {
      expect(caseKind({ id, args: ["x"], exit: 0 })).toBe("help");
    }
    expect(caseKind({ id: "live-call--status", args: ["status"], exit: 0 })).toBe("success");
    expect(caseKind({ id: "any", args: ["people", "-h"], exit: 0 })).toBe("help");
    expect(caseKind({ id: "any", args: ["modules", "--help"], exit: 0 })).toBe("help");
    expect(caseKind({ id: "any", args: ["help", "modules"], exit: 0 })).toBe("help");
    expect(caseKind({ id: "help--update-finish", args: ["update-finish", "--help"], exit: 2 })).toBe("error");
    expect(caseKind({ id: "err--no-args", args: [], exit: 2 })).toBe("error");
  });

  test("the golden help surface: clap, a generated operation help and a generated listing", () => {
    const clap = "Do things\n\nUsage: omzero login [OPTIONS] <TARGET|--url <URL>> [REST]...\n\nArguments:\n  [TARGET]  The server\n\nOptions:\n      --url <URL>  The URL (see `--email`)\n  -y, --yes        Trust it\n  -h, --help       Print help\n";
    expect(parseGoldenHelp(clap)).toEqual({ commands: [], commandsSection: false, options: ["--url", "--yes", "-y", "--help", "-h"], positionals: ["TARGET", "REST"] });
    const group = "Saved servers\n\nUsage: omzero profile <COMMAND>\n\nCommands:\n  list    List them\n  use     Pick one\n  help    Print this message\n\nOptions:\n  -h, --help  Print help\n";
    expect(parseGoldenHelp(group)).toMatchObject({ commands: ["list", "use", "help"], commandsSection: true, positionals: [] });
    const op = "tasks search <project_id>\n  Find tasks\n  GET /api/v1/tasks/search\n  --q <string> (required)  Words.\n  --limit <integer>  At most 50.\n";
    expect(parseGoldenHelp(op)).toEqual({ commands: ["tasks search"], commandsSection: false, options: ["--q", "--limit"], positionals: ["project_id"] });
    const listing = "  people get                       Get a person\n  people teams list                List teams\n";
    expect(parseGoldenHelp(listing)).toEqual({ commands: ["people get", "people teams list"], commandsSection: false, options: [], positionals: [] });
    expect(hasWords("  people   teams list  x", "people teams list")).toBe(true);
    expect(hasWords("self-updates", "self-update")).toBe(false);
    expect(hasWords("--help", "help")).toBe(false);
  });

  test("help surface: a missing or unnamed extra subcommand and an extra option are errors, rewording and order are free, an extra --help is a warning", () => {
    const golden = "About\n\nUsage: omzero cat [OPTIONS] <FILE>\n\nCommands:\n  show  Show it\n  list  List them\n\nArguments:\n  <FILE>  The file\n\nOptions:\n      --json  JSON\n  -n, --number  Number\n";
    const other = "usage: omzero cat [options] <file>\n\nsubcommands:\n  list   lists\n  show   shows\n\noptions:\n  -n, --number   number lines\n  --json         as JSON\n";
    expect(compareHelpSurface(golden, other)).toEqual([]);
    expect(compareHelpSurface(golden, other.replace("  show   shows\n", ""))).toEqual([{ severity: "error", field: "help commands", message: "missing in actual: show" }]);
    expect(compareHelpSurface(golden, `${other}  --verbose      say more\n`)).toEqual([{ severity: "error", field: "help options", message: "only in actual: --verbose" }]);
    expect(compareHelpSurface(golden, `${other}  -h, --help     help\n`)).toEqual([{ severity: "warning", field: "help options", message: "only in actual: --help, -h" }]);
    expect(compareHelpSurface(golden, `${other.replace("-n, ", "")}  extra  more\n`.replace("subcommands:\n", "subcommands:\n  edit   edits\n"))).toEqual([
      { severity: "error", field: "help commands", message: "only in actual: edit" },
      { severity: "error", field: "help options", message: "missing in actual: -n" },
    ]);
    expect(compareHelpSurface(golden, other.replaceAll("<file>", "FILE"))).toEqual([{ severity: "error", field: "help arguments", message: "missing in actual: <FILE>" }]);
  });

  test("help surface: named additions are info, the rest still differences", () => {
    const golden = "About\n\nUsage: omzero cat [OPTIONS]\n\nCommands:\n  show  Show it\n\nOptions:\n      --json  JSON\n";
    const actual = "About\n\nUsage: omzero cat [OPTIONS]\n\nCommands:\n  show  Show it\n  edit  Edit it\n  wipe  Wipe it\n\nOptions:\n      --json  JSON\n      --verbose  More\n      --quiet  Less\n";
    const added = parseCliAdded({
      options: [{ command: "cat", option: "--verbose", reason: "r", ref: "b 1" }],
      commands: [{ command: "cat edit", reason: "r", ref: "b 2" }],
    });
    expect(compareHelpSurface(golden, actual, helpAdditions(added, "cat"))).toEqual([
      { severity: "info", field: "help commands", message: "added since v0.2.5: edit (b 2)" },
      { severity: "error", field: "help commands", message: "only in actual: wipe" },
      { severity: "info", field: "help options", message: "added since v0.2.5: --verbose (b 1)" },
      { severity: "error", field: "help options", message: "only in actual: --quiet" },
    ]);
    // The same entries say nothing about another command's help.
    expect(compareHelpSurface(golden, actual, helpAdditions(added, "dog")).map((d) => d.severity)).toEqual(["error", "error"]);
    // Prose that quotes flags declares no option; an option line does.
    const op = "proxmox enroll script\n  The enroll script that Proxmox nodes run\n  GET /api/v1/proxmox/enroll.sh\n";
    const quoting = op.replace("nodes run\n", "nodes run: curl … | bash -s -- <code>, or enroll.sh --remove\n");
    expect(compareHelpSurface(op, quoting)).toEqual([]);
    expect(compareHelpSurface(op, `${op}  --remove  Remove the node\n`)).toEqual([{ severity: "error", field: "help options", message: "only in actual: --remove" }]);
    // A named built-in command answers the help v0.2.5 refused, and nothing broader.
    const builtin = parseCliAdded({ commands: [{ command: "setup retry", after: "setup status", builtin: true, reason: "r", ref: "b 3" }, { command: "sign nda get", reason: "r", ref: "b 4" }] });
    expect(builtinHelpCase(["setup", "retry", "--help"], 2, builtin)?.ref).toBe("b 3");
    expect(builtinHelpCase(["setup", "help", "retry"], 2, builtin)?.ref).toBe("b 3");
    expect(builtinHelpCase(["setup", "retry", "--help"], 0, builtin)).toBeUndefined();
    expect(builtinHelpCase(["setup", "retry", "dns"], 2, builtin)).toBeUndefined();
    expect(builtinHelpCase(["setup", "retry", "x", "--help"], 2, builtin)).toBeUndefined();
    expect(builtinHelpCase(["sign", "nda", "get", "--help"], 2, builtin)).toBeUndefined();
    expect(caseCommand(["login", "--help"])).toBe("login");
    expect(caseCommand(["help", "people", "teams"])).toBe("people teams");
    expect(caseCommand(["--help"])).toBe("");
    expect(caseCommand(["server", "help"])).toBe("server");
    expect(caseCommand(["server", "help", "domain"])).toBe("server domain");
    expect(() => parseCliAdded({ options: [{ command: "login", option: "--api-key" }] })).toThrow();
  });

  test("golden/added-0.3.0.json (cli) parses and names every generated CLI addition", () => {
    // Every named operation of a module v0.2.5 already had names its generated command, as server/src/cli/dynamic.ts
    // spells it (dots and underscores as spaces). The other commands in the file are written by hand.
    const generated = NAMED_OPERATIONS.filter((id) => !NAMED_OPENAPI.modules_added.includes(id.split(".")[0] ?? "")).map((id) => id.replace(/[._]/g, " "));
    const commands = NAMED.commands.map((c) => c.command);
    expect(new Set(commands).size).toBe(commands.length);
    for (const g of generated) expect([g, commands.includes(g)]).toEqual([g, true]);
    // A module row for each new module, in the three module-list cases.
    expect(NAMED.rows.map((r) => r.id).toSorted()).toEqual([...NAMED_OPENAPI.modules_added].toSorted());
    for (const r of NAMED.rows) expect(r.cases).toEqual(["live-call--api-modules", "live-call--api-modules-json", "live-call--local-api"]);
    // Each named option applies to the help of its own command.
    for (const o of NAMED.options) expect([o.command, helpAdditions(NAMED, o.command).options.has(o.option)]).toEqual([o.command, true]);
    expect(() => parseCliAdded({ rows: [{ id: "a", after: "b", cases: [], value: { id: "a" }, reason: "r", ref: "x" }] })).toThrow();
    expect(() => parseCliAdded({ rows: [{ id: "a", after: "b", cases: ["c"], value: { id: "z" }, reason: "r", ref: "x" }] })).toThrow();
    expect(() => parseCliAdded({ rows: [{ id: "a", after: "b", cases: ["c"], value: { id: "a", x: {} }, reason: "r", ref: "x" }] })).toThrow();
    expect(() => parseCliAdded({ commands: [{ command: "a b", after: "", reason: "r", ref: "x" }] })).toThrow();
  });

  test("errors: status and code lines and JSON error bodies", () => {
    expect(statusLines("error: 404 not_found: person not found\nhint: Check the id or path.\nerror: no account\n")).toEqual(["404 not_found"]);
    expect(errorBodies('{"error":{"code":"invalid_body","message":"m","fields":{"b":"x","a":"y"}}}\n')).toEqual([{ code: "invalid_body", fields: ["a", "b"] }]);
    expect(errorBodies('note\n{"code":"conflict","message":"m","hint":"h","fields":[{"field":"name","message":"taken"}]}\n')).toEqual([{ code: "conflict", fields: ["name"] }]);
    expect(errorBodies('{"items":[]}')).toEqual([]);
    const g = { stdout: "", stderr: "error: 404 not_found: person not found\nhint: Check the id or path.\n" };
    const reworded = compareStreams({ id: "x" }, "error", g, { stdout: "", stderr: "error: 404 not_found: gone\n" }, ["x"], false);
    expect(reworded.map((f) => `${f.severity} ${f.class} ${f.field}`)).toEqual(["warning wording stderr (wording)"]);
    const other = compareStreams({ id: "x" }, "error", g, { stdout: "", stderr: "error: 403 forbidden: no\n" }, ["x"], false);
    expect(other.map((f) => `${f.severity} ${f.class ?? "behaviour"} ${f.field}`)).toEqual(["error behaviour stderr error status and code", "warning wording stderr (wording)"]);
  });

  test("rejected input: stdout and a non-empty stderr are BEHAVIOUR, only the stderr text is WORDING", () => {
    const g = { stdout: "", stderr: "error: unexpected argument '--nope' found\n" };
    const kinds = (a: { stdout: string; stderr: string }) =>
      compareStreams({ id: "x" }, "error", g, a, ["x"], false).map((f) => `${f.severity} ${f.class ?? "behaviour"} ${f.field}`);
    expect(kinds({ stdout: "", stderr: "Unknown option: --nope\n" })).toEqual(["warning wording stderr (wording)"]);
    expect(kinds({ stdout: "Usage: omzero ...\n", stderr: "Unknown option: --nope\n" })).toEqual(["error behaviour stdout", "warning wording stderr (wording)"]);
    expect(kinds({ stdout: "", stderr: "" })).toEqual(["error behaviour stderr"]);
    const data = { stdout: "service:  inactive\n", stderr: "error: no server\n" };
    expect(compareStreams({ id: "x" }, "error", data, { stdout: "service: inactive\n", stderr: "error: no server\n" }, ["x"], false)[0]).toMatchObject({ severity: "error", field: "stdout" });
    expect(compareStreams({ id: "x" }, "error", { stdout: "", stderr: "" }, { stdout: "", stderr: "warn\n" }, ["x"], false).map((f) => f.field)).toEqual(["stderr (wording)"]);
  });

  test("unordered cases: row order of a table or JSON items is ignored, their content is not", () => {
    const table = "NAME  EMAIL\nSam   s@example.com\nAda   a@example.com\n";
    const swapped = "NAME  EMAIL\nAda   a@example.com\nSam   s@example.com\n";
    expect(canonicalOrder(table)).toBe(canonicalOrder(swapped));
    const kinds = (c: { id: string; unordered?: boolean }, a: string, g = table) =>
      compareStreams(c, "success", { stdout: g, stderr: "" }, { stdout: a, stderr: "" }, ["x"], false).map((f) => f.field);
    expect(kinds({ id: "x", unordered: true }, swapped)).toEqual([]);
    expect(kinds({ id: "x" }, swapped)).toEqual(["stdout"]);
    expect(kinds({ id: "x", unordered: true }, "NAME  EMAIL\nAda   a@example.com\nSam   z@example.com\n")).toEqual(["stdout"]);
    expect(kinds({ id: "x", unordered: true }, "EMAIL  NAME\nAda   a@example.com\nSam   s@example.com\n")).toEqual(["stdout"]);
    const json = '{\n  "items": [\n    {"id": 1, "n": 1.0},\n    {"id": 9007199254740993}\n  ],\n  "next_cursor": null\n}\n';
    const jsonSwapped = '{"items": [{"id": 9007199254740993}, {"id": 1, "n": 1.0}], "next_cursor": null}\n';
    expect(canonicalOrder(json)).toBe(canonicalOrder(jsonSwapped));
    expect(canonicalOrder(json)).toContain("9007199254740993");
    expect(canonicalOrder(json)).not.toBe(canonicalOrder(jsonSwapped.replace("9007199254740993", "9007199254740992")));
  });

  test("success: stdout is data (error), stderr wording (warning); version stdout is data", () => {
    const g = { stdout: "a\n", stderr: "" };
    expect(compareStreams({ id: "x" }, "success", g, { stdout: "a\n", stderr: "note\n" }, ["x"], false).map((f) => `${f.severity} ${f.field}`)).toEqual(["warning stderr (wording)"]);
    expect(compareStreams({ id: "x" }, "success", g, { stdout: "b\n", stderr: "" }, ["x"], false).map((f) => `${f.severity} ${f.field}`)).toEqual(["error stdout"]);
    expect(compareStreams({ id: "x" }, "version", { stdout: "omzero <version>\n", stderr: "" }, { stdout: "omzero v<version>\n", stderr: "" }, ["x"], false)[0]).toMatchObject({ severity: "error", field: "stdout" });
  });

  test("another library's layout and wording, same surface and data: no BEHAVIOUR error", () => {
    const s = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=reworded ${COMMAND}` }));
    expect(s.findings.map(line)).toEqual([
      "help warning behaviour help commands: only in actual: help",
      "help warning behaviour help options: only in actual: --version, -V, --help, -h",
      "help warning wording stdout (wording)",
      "config warning wording stderr (wording)",
      "status-no-server warning wording stderr (wording)",
      "help--cat warning wording stdout (wording)",
      "get-missing warning wording stderr (wording)",
      "create-invalid warning wording stdout (wording)",
      "unknown warning wording stderr (wording)",
    ]);
    expect(s.stats.cases).toBe("12 golden / 12 selected / 10 run / 10 passed / 2 skipped");
    expect(s.stats.wording).toBe("7 case(s) with WORDING differences");
  });

  test("strictWording restores the byte-for-byte comparison", () => {
    const s = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=reworded ${COMMAND}`, strictWording: true }));
    expect(s.findings.filter((f) => f.class === "wording").every((f) => f.severity === "error")).toBe(true);
    expect(s.stats.cases).toBe("12 golden / 12 selected / 10 run / 3 passed / 2 skipped");
  });

  test("a changed surface, data, status or error code is BEHAVIOUR", () => {
    const s = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=broken ${COMMAND}` }));
    expect(s.findings.filter((f) => f.severity === "error").map(line)).toEqual([
      "help error behaviour help commands: missing in actual: config",
      "config error behaviour stdout",
      "help--cat error behaviour help options: missing in actual: --number, -n",
      "help--cat error behaviour help arguments: missing in actual: <FILE>",
      "get-missing error behaviour stderr error status and code",
      "create-invalid error behaviour stdout error body fields",
    ]);
    const extra = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=extra ${COMMAND}`, filter: /^help--cat$/ }));
    expect(extra.findings.map(line)).toEqual(["help--cat error behaviour help options: only in actual: --verbose", "help--cat warning wording stdout (wording)"]);
  });

  test("added-0.3.0.json cli key: a listed added option is a note, an unlisted extra option is still an error", () => {
    const listed = parseCliAdded({ options: [{ command: "cat", option: "--verbose", reason: "say more", ref: "v0 abc123" }], commands: [] });
    const ok = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=extra ${COMMAND}`, filter: /^help--cat$/, added: listed }));
    expect(ok.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(ok.notes).toContain("cat: added since v0.2.5: --verbose (v0 abc123)");
    const other = parseCliAdded({ options: [{ command: "cat", option: "--quiet", reason: "say less", ref: "v0 abc123" }], commands: [] });
    const bad = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=extra ${COMMAND}`, filter: /^help--cat$/, added: other }));
    expect(bad.findings.filter((f) => f.severity === "error").map(line)).toEqual(["help--cat error behaviour help options: only in actual: --verbose"]);
    const elsewhere = parseCliAdded({ options: [{ command: "dog", option: "--verbose", reason: "say more", ref: "v0 abc123" }], commands: [] });
    const wrongCommand = runCases(loadCases(DIR), options({ command: `FAKE_CLI_VARIANT=extra ${COMMAND}`, filter: /^help--cat$/, added: elsewhere }));
    expect(wrongCommand.findings.filter((f) => f.severity === "error").map(line)).toEqual(["help--cat error behaviour help options: only in actual: --verbose"]);
  });
});

// The named 0.3.0 additions against the real v0.2.5 golden.
// Each is accepted only by name and at its position, with every v0.2.5 byte intact. The actual texts below are what the v0.3.0 CLI printed in the live run (done/cli-live.md).
const GOLDEN = join(import.meta.dir, "golden");
const NAMED = parseCliAdded((JSON.parse(readFileSync(join(GOLDEN, "added-0.3.0.json"), "utf8")) as { cli: unknown }).cli);
const NAMED_OPENAPI = (JSON.parse(readFileSync(join(GOLDEN, "added-0.3.0.json"), "utf8")) as { openapi: { modules_added: string[]; modules: Record<string, { paths?: { operations: Record<string, string> }[] }> } }).openapi;
const NAMED_OPERATIONS = Object.values(NAMED_OPENAPI.modules).flatMap((m) => (m.paths ?? []).flatMap((p) => Object.values(p.operations)));
const goldenOut = (id: string) => readFileSync(join(GOLDEN, "cli", `${id}.out`), "utf8");

function judge(id: string, args: string[], actual: string, added = NAMED, strict = false) {
  const infos: string[] = [];
  const kind = caseKind({ id, args, exit: 0 });
  const findings = compareStreams({ id, args }, kind, { stdout: goldenOut(id), stderr: "" }, { stdout: actual, stderr: "" }, [id], strict, added, infos);
  return { errors: findings.filter((f) => f.severity === "error").map((f) => `${f.field}${f.message === undefined ? "" : `: ${f.message}`}`), all: findings.map((f) => `${f.severity} ${f.field}`), infos };
}

const insertAfter = (text: string, anchor: string, lines: string[]) => {
  expect(text).toContain(`${anchor}\n`);
  return text.replace(`${anchor}\n`, `${[anchor, ...lines].join("\n")}\n`);
};
const SIGN_ROW = "true     sign         built_in  Sign";
const UI_ROW = "true     ui           built_in  Sidebar";
const DRIVE_ROW = "true     drive        built_in  Drive";
const EXPENSES_ROW = "true     expenses     built_in  Expenses";
const CRM_ROW = "true     crm          built_in  CRM";
const AUDIT_ROW = "true     audit        built_in  Audit";
const table030 = () => insertAfter(insertAfter(goldenOut("live-call--api-modules"), SIGN_ROW, [DRIVE_ROW]), UI_ROW, [EXPENSES_ROW, CRM_ROW, AUDIT_ROW]);

type Item = Record<string, unknown>;
function json030(edit: (items: Item[]) => void = () => {}): string {
  const doc = JSON.parse(goldenOut("live-call--api-modules-json")) as { items: Item[] };
  const at = (id: string) => doc.items.findIndex((i) => i.id === id);
  doc.items.splice(at("sign") + 1, 0, { enabled: true, id: "drive", kind: "built_in", name: "Drive" });
  doc.items.splice(at("ui") + 1, 0, { enabled: true, id: "expenses", kind: "built_in", name: "Expenses" });
  doc.items.splice(at("expenses") + 1, 0, { enabled: true, id: "crm", kind: "built_in", name: "CRM" });
  doc.items.splice(at("crm") + 1, 0, { enabled: true, id: "audit", kind: "built_in", name: "Audit" });
  edit(doc.items);
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The named drive row with some fields replaced. */
const row = (over: object) => parseCliAdded({ rows: [{ ...NAMED.rows[0], ...over }] });

const API_MODULES = ["api", "GET", "/api/modules"];
const STDOUT_DIFFERS = ["stdout: differs after normalization"];

describe("named 0.3.0 additions: module rows in a successful stdout", () => {
  test("the table cases accept drive after sign, expenses after ui and crm after expenses, as notes", () => {
    for (const [id, args] of [
      ["live-call--api-modules", API_MODULES],
      ["live-call--local-api", ["--local", ...API_MODULES]],
    ] as const) {
      const r = judge(id, [...args], table030());
      expect(r.all).toEqual([]);
      expect(r.infos).toEqual([`${id}: added since v0.2.5: row drive after sign (v032/drive 8349fe0f)`, `${id}: added since v0.2.5: row expenses after ui (v032/expenses 78cb7ae9)`, `${id}: added since v0.2.5: row crm after expenses (v032/crm-api)`, `${id}: added since v0.2.5: row audit after crm (v032/audit-view)`]);
    }
  });

  test("the JSON case accepts the three items at their place", () => {
    const r = judge("live-call--api-modules-json", ["--json", ...API_MODULES], json030());
    expect(r.all).toEqual([]);
    expect(r.infos).toHaveLength(4);
  });

  const id = "live-call--api-modules";
  const t = table030();
  const negatives: [string, string][] = [
    ["a v0.2.5 row removed", t.replace("true     meet         built_in  Meetings\n", "")],
    ["a v0.2.5 row renamed", t.replace("built_in  Meetings", "built_in  Meetups")],
    ["a v0.2.5 id renamed", t.replace("true     meet    ", "true     meets   ")],
    ["two v0.2.5 rows reordered", t.replace("true     docs         built_in  Docs\ntrue     erp          built_in  ERP\n", "true     erp          built_in  ERP\ntrue     docs         built_in  Docs\n")],
    ["a v0.2.5 row changed", t.replace("true     chat ", "false    chat ")],
    ["a v0.2.5 column widened", t.replaceAll(/^(\S+\s+\S+\s+)/gm, "$1 ")],
    ["an unnamed extra row", insertAfter(t, "true     tasks        built_in  Tasks", ["true     wiki         built_in  Wiki"])],
    ["an unnamed extra row at the end", `${t}true     zz           service   Zz\n`],
    ["a named row at the wrong position", insertAfter(t.replace(`${DRIVE_ROW}\n`, ""), "true     meet         built_in  Meetings", [DRIVE_ROW])],
    ["a named row after the service modules", `${t.replace(`${EXPENSES_ROW}\n`, "")}${EXPENSES_ROW}\n`],
    ["a named row changed", t.replace(DRIVE_ROW, "true     drive        built_in  Files")],
    ["a named row disabled", t.replace(DRIVE_ROW, "false    drive        built_in  Drive")],
    ["a named row twice", insertAfter(t, DRIVE_ROW, [DRIVE_ROW])],
    ["a named row missing", t.replace(`${DRIVE_ROW}\n`, "")],
    ["the crm row missing", t.replace(`${CRM_ROW}\n`, "")],
    ["the crm row before expenses", t.replace(`${EXPENSES_ROW}\n${CRM_ROW}\n`, `${CRM_ROW}\n${EXPENSES_ROW}\n`)],
    ["v0.2.5 output without the named rows", goldenOut(id)],
  ];
  for (const [name, actual] of negatives) {
    test(`table, must fail: ${name}`, () => {
      expect(actual).not.toBe(t);
      expect(judge(id, API_MODULES, actual).errors).toEqual(STDOUT_DIFFERS);
      expect(judge("live-call--local-api", ["--local", ...API_MODULES], actual).errors).toEqual(STDOUT_DIFFERS);
    });
  }

  const jsonNegatives: [string, string][] = [
    ["a v0.2.5 item removed", json030((items) => items.splice(items.findIndex((i) => i.id === "meet"), 1))],
    ["a v0.2.5 item renamed", json030((items) => Object.assign(items.find((i) => i.id === "meet") ?? {}, { name: "Meetups" }))],
    ["two v0.2.5 items reordered", json030((items) => items.splice(items.findIndex((i) => i.id === "docs"), 2, ...items.slice(items.findIndex((i) => i.id === "docs"), items.findIndex((i) => i.id === "docs") + 2).toReversed()))],
    ["a v0.2.5 item changed", json030((items) => Object.assign(items.find((i) => i.id === "chat") ?? {}, { enabled: false }))],
    ["a v0.2.5 item with a new field", json030((items) => Object.assign(items.find((i) => i.id === "chat") ?? {}, { version: "1" }))],
    ["an unnamed extra item", json030((items) => items.splice(3, 0, { enabled: true, id: "wiki", kind: "built_in", name: "Wiki" }))],
    ["a named item at the wrong position", json030((items) => items.push(...items.splice(items.findIndex((i) => i.id === "drive"), 1)))],
    ["a named item changed", json030((items) => Object.assign(items.find((i) => i.id === "expenses") ?? {}, { kind: "service" }))],
    ["a named item with its keys in another order", json030((items) => items.splice(items.findIndex((i) => i.id === "drive"), 1, { id: "drive", enabled: true, kind: "built_in", name: "Drive" }))],
    ["a named item missing", json030((items) => items.splice(items.findIndex((i) => i.id === "expenses"), 1))],
    ["compact JSON", `${JSON.stringify(JSON.parse(json030()))}\n`],
  ];
  for (const [name, actual] of jsonNegatives) {
    test(`JSON, must fail: ${name}`, () => {
      expect(actual).not.toBe(json030());
      expect(judge("live-call--api-modules-json", ["--json", ...API_MODULES], actual).errors).toEqual(STDOUT_DIFFERS);
    });
  }

  test("must fail: the named rows in a case they do not name", () => {
    const other = parseCliAdded({ rows: NAMED.rows.map((r) => ({ ...r, cases: ["live-call--local-api"] })) });
    expect(judge(id, API_MODULES, t, other).errors).toEqual(STDOUT_DIFFERS);
    expect(judge("live-call--local-api", ["--local", ...API_MODULES], t, other).errors).toEqual([]);
  });

  test("must fail: a named row that cannot be placed (no anchor, or wider than its v0.2.5 column)", () => {
    expect(judge(id, API_MODULES, t, row({ after: "nope" })).errors).toEqual(['stdout: named rows cannot be placed: row drive: 0 table rows with ID "nope" (needs exactly one)', ...STDOUT_DIFFERS]);
    const wide = row({ id: "a-very-long-module", value: { enabled: true, id: "a-very-long-module", kind: "built_in", name: "Long" } });
    expect(judge(id, API_MODULES, t, wide).errors[0]).toBe('stdout: named rows cannot be placed: row a-very-long-module: ID "a-very-long-module" is wider than the v0.2.5 column');
    expect(judge("live-call--api-modules-json", ["--json", ...API_MODULES], json030(), row({ after: "nope" })).errors[0]).toBe(
      'stdout: named rows cannot be placed: row drive: 0 items with id "nope" (needs exactly one)',
    );
  });
});

const SIGN_NDA = [
  "  sign nda create                  Create the NDA or MNDA document",
  "  sign nda delete                  Delete the NDA or MNDA document",
  "  sign nda get                     Show the NDA or MNDA wording",
  "  sign nda list                    List the NDA and MNDA documents",
  "  sign nda preview                 Preview the NDA or MNDA as a PDF",
  "  sign nda reset                   Reset the NDA or MNDA to the starter",
  "  sign nda send                    Send the NDA or MNDA in one click",
  "  sign nda sent get                Show the copy of an NDA as it was sent",
  "  sign nda settings get            Show our company and signer for NDAs",
  "  sign nda settings set            Set our company and signer for NDAs",
  "  sign nda update                  Change the NDA or MNDA wording",
];
const SIGN_INFO = "  sign info                        Whether Sign runs, where signing links open and what you may do";
const sign030 = () => insertAfter(goldenOut("live-module--sign"), SIGN_INFO, SIGN_NDA);
const TASKS_SYNC = "  tasks admin sync                 Bring the engine's people and project webhooks in line now (admin)";
const TASKS_ASSIGNEE = ["  tasks assignee add               Assign a task to one more person", "  tasks assignee remove            Take one person off a task's assignees"];
const RECEIVER = "  --receiver <string>  Who receives their Drive files: a person id or email; you when left out.";

describe("named 0.3.0 additions: generated commands and options in help", () => {
  test("the sign and tasks listings accept their named rows at their place: notes, no WORDING left", () => {
    const sign = judge("live-module--sign", ["sign", "--help"], sign030());
    expect(sign.all).toEqual([]);
    expect(sign.infos).toHaveLength(SIGN_NDA.length);
    expect(sign.infos[0]).toBe("sign: added since v0.2.5: sign nda create (v032/nda bdb8e516)");
    const tasks = judge("live-module--tasks", ["tasks", "--help"], insertAfter(goldenOut("live-module--tasks"), TASKS_SYNC, TASKS_ASSIGNEE));
    expect(tasks.all).toEqual([]);
    expect(tasks.infos).toEqual(["tasks: added since v0.2.5: tasks assignee add (v032/tasks-assignees 39fe36c7)", "tasks: added since v0.2.5: tasks assignee remove (v032/tasks-assignees 39fe36c7)"]);
  });

  test("people delete --receiver is accepted as a note, with no WORDING left", () => {
    const r = judge("live-op--people-delete", ["people", "delete", "--help"], `${goldenOut("live-op--people-delete")}${RECEIVER}\n`);
    expect(r.all).toEqual([]);
    expect(r.infos).toEqual(["people delete: added since v0.2.5: --receiver (v032/drive b841ac85)"]);
  });

  const s = sign030();
  const listingNegatives: [string, string, string[]][] = [
    ["a v0.2.5 row removed", s.replace(`${SIGN_INFO}\n`, ""), ["help commands: missing in actual: sign info", "help commands: added since v0.2.5 but out of place: sign nda create follows sign fields set, named after sign info"]],
    ["a v0.2.5 row renamed", s.replace("  sign fields set ", "  sign fields put "), ["help commands: missing in actual: sign fields set", "help commands: only in actual: sign fields put"]],
    ["an unnamed extra row", insertAfter(s, SIGN_NDA[10] ?? "", ["  sign nda archive                 Archive it"]), ["help commands: only in actual: sign nda archive"]],
    ["a named row at the wrong position", `${s.replace(`${SIGN_NDA[0]}\n`, "")}${SIGN_NDA[0]}\n`, ["help commands: added since v0.2.5 but out of place: sign nda delete follows sign info, named after sign nda create", "help commands: added since v0.2.5 but out of place: sign nda create follows sign templates use, named after sign info"]],
    ["a named row listed twice", insertAfter(s, SIGN_NDA[10] ?? "", [SIGN_NDA[10] ?? ""]), ["help commands: added since v0.2.5, listed more than once: sign nda update"]],
    ["another module's named row", insertAfter(s, SIGN_NDA[10] ?? "", ["  tasks assignee add               Assign a task to one more person"]), ["help commands: only in actual: tasks assignee add"]],
  ];
  for (const [name, actual, errors] of listingNegatives) {
    test(`sign listing, must fail: ${name}`, () => {
      expect(judge("live-module--sign", ["sign", "--help"], actual).errors).toEqual(errors);
    });
  }

  test("listing order and descriptions of v0.2.5 rows stay WORDING, as for v0.2.5 itself (an error only with --strict-wording)", () => {
    const reordered = s.replace(`${SIGN_INFO}\n`, "").replace("  sign fields set ", `${SIGN_INFO}\n  sign fields set `);
    const moved = judge("live-module--sign", ["sign", "--help"], reordered);
    expect(moved.errors).toEqual(["help commands: added since v0.2.5 but out of place: sign nda create follows sign fields set, named after sign info"]);
    const reworded = judge("live-module--sign", ["sign", "--help"], s.replace("Place a draft's fields", "Place fields"));
    expect(reworded.all).toEqual(["warning stdout (wording)"]);
    expect(judge("live-module--sign", ["sign", "--help"], s.replace("Place a draft's fields", "Place fields"), NAMED, true).errors).toEqual(["stdout (wording): help text differs after normalization (the surface above is what counts)"]);
  });

  const p = `${goldenOut("live-op--tasks-search")}  --assignee <string>  Only this person.\n`;
  const optionNegatives: [string, string, string, string[]][] = [
    ["an unnamed extra option", "live-op--people-delete", `${goldenOut("live-op--people-delete")}${RECEIVER}\n  --keep  Keep files.\n`, ["help options: only in actual: --keep"]],
    ["a named option on another command", "live-op--people-get", `${goldenOut("live-op--people-get")}${RECEIVER}\n`, ["help options: only in actual: --receiver"]],
    ["a v0.2.5 option removed", "live-op--tasks-search", goldenOut("live-op--tasks-search").replace(/^ {2}--limit.*\n/m, ""), ["help options: missing in actual: --limit"]],
    ["a v0.2.5 option renamed", "live-op--tasks-search", goldenOut("live-op--tasks-search").replace("--limit", "--max"), ["help options: missing in actual: --limit", "help options: only in actual: --max"]],
    ["an unnamed option beside v0.2.5's", "live-op--tasks-search", p, ["help options: only in actual: --assignee"]],
  ];
  for (const [name, id, actual, errors] of optionNegatives) {
    test(`options, must fail: ${name}`, () => {
      expect(judge(id, id.replace("live-op--", "").split("-").concat("--help"), actual).errors).toEqual(errors);
    });
  }
});

describe("profiles and server.toml", () => {
  test("profiles.toml in any valid TOML form, and an invalid file is an error naming it", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-parity-toml-"));
    try {
      mkdirSync(join(dir, "omegastar-zero"));
      const file = join(dir, "omegastar-zero", "profiles.toml");
      writeFileSync(file, 'current = "b"\nprofiles.a.url = "https://h:1" # comment\n[ profiles . "b" ]\nurl = """\nhttps://h:2"""\napi_key = "k\\"q\\u00e9"\nfingerprint = \'ff\'\n');
      expect(profileAccess(dir)).toEqual({ url: "https://h:2", fingerprint: "ff", apiKey: 'k"qé' });
      expect(profileAccess(dir, "a")).toEqual({ url: "https://h:1" });
      writeFileSync(file, 'current = "a"\nprofiles = { a = { url = "https://h:3", session = "s" } }\n');
      expect(profileAccess(dir)).toEqual({ url: "https://h:3", apiKey: "s" });
      writeFileSync(file, "current = [\n");
      expect(() => profileAccess(dir)).toThrow(`${file} is not valid TOML`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the current profile and the server's facts", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-parity-prof-"));
    try {
      mkdirSync(join(dir, "omegastar-zero"));
      writeFileSync(
        join(dir, "omegastar-zero", "profiles.toml"),
        `current = "admin"\n\n[profiles.admin]\nurl = "https://127.0.0.1:8443"\nfingerprint = "${FP}"\napi_key = "omz_k_x"\nsession = ""\n`,
      );
      expect(profileAccess(dir)).toEqual({ url: "https://127.0.0.1:8443", fingerprint: FP, apiKey: "omz_k_x" });
      expect(() => profileAccess(dir, "nope")).toThrow('has no profile "nope"');
      writeFileSync(join(dir, "server.toml"), 'data_dir = "/srv/omz"\ndatabase_url = "postgres://omz:pw@127.0.0.1:5432/omz_db"\n[bouncer]\ndata_dir = "/other"\n');
      expect(serverConfigFacts(join(dir, "server.toml"))).toEqual({ serverData: "/srv/omz", database: "omz_db" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
