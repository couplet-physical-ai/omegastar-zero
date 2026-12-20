import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalOrder, commandArgv, compareStreams, INSTALLATION_MARKERS, detectVersion, loadCases, profileAccess, runCases, serverConfigFacts, type CliOptions } from "./lib/cli.ts";
import { caseKind, compareHelpSurface, errorBodies, hasWords, parseGoldenHelp, statusLines } from "./lib/clisurface.ts";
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
  });

  test("offline: every case without a server passes, server cases are skipped", () => {
    const s = runCases(loadCases(DIR), options());
    expect(s.findings).toEqual([]);
    expect(s.skipped.map((x) => x.id)).toEqual(["status", "local-status"]);
    expect(s.stats.cases).toBe("12 golden / 12 selected / 10 run / 10 passed / 2 skipped");
  });

  test('requires "no-installation": skipped when a server is installed on the machine', () => {
    const cases = loadCases(DIR).filter((c) => c.id === "help").map((c) => ({ ...c, requires: "no-installation" }));
    expect(runCases(cases, options()).skipped).toEqual([]);
    const marker = join(mkdtempSync(join(tmpdir(), "omz-marker-")), "server.toml");
    writeFileSync(marker, "");
    INSTALLATION_MARKERS.push(marker);
    try {
      expect(runCases(cases, options()).skipped).toEqual([{ id: "help", reason: `expects no server installed on this machine, but ${marker} exists` }]);
    } finally {
      INSTALLATION_MARKERS.pop();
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

  test("help surface: missing subcommand error, reworded and reordered warning-free, extra option error, extra --help warning", () => {
    const golden = "About\n\nUsage: omzero cat [OPTIONS] <FILE>\n\nCommands:\n  show  Show it\n  list  List them\n\nArguments:\n  <FILE>  The file\n\nOptions:\n      --json  JSON\n  -n, --number  Number\n";
    const other = "usage: omzero cat [options] <file>\n\nsubcommands:\n  list   lists\n  show   shows\n\noptions:\n  -n, --number   number lines\n  --json         as JSON\n";
    expect(compareHelpSurface(golden, other)).toEqual([]);
    expect(compareHelpSurface(golden, other.replace("  show   shows\n", ""))).toEqual([{ severity: "error", field: "help commands", message: "missing in actual: show" }]);
    expect(compareHelpSurface(golden, `${other}  --verbose      say more\n`)).toEqual([{ severity: "error", field: "help options", message: "only in actual: --verbose" }]);
    expect(compareHelpSurface(golden, `${other}  -h, --help     help\n`)).toEqual([{ severity: "warning", field: "help options", message: "only in actual: --help, -h" }]);
    expect(compareHelpSurface(golden, `${other.replace("-n, ", "")}  extra  more\n`.replace("subcommands:\n", "subcommands:\n  edit   edits\n"))).toEqual([
      { severity: "warning", field: "help commands", message: "only in actual: edit" },
      { severity: "error", field: "help options", message: "missing in actual: -n" },
    ]);
    expect(compareHelpSurface(golden, other.replaceAll("<file>", "FILE"))).toEqual([{ severity: "error", field: "help arguments", message: "missing in actual: <FILE>" }]);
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
      "help warning behaviour help options: only in actual: --version, --help, -V, -h",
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
