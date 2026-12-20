import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrationsNotRead, parseArgs, UsageError } from "./check.ts";
import { applyOpenApiAdded, loadOpenApiAdded } from "./lib/added.ts";
import type { Json } from "./lib/json.ts";

const HERE = import.meta.dir;
const CHECK = join(HERE, "check.ts");
const FIXTURES = join(HERE, "fixtures");
const BUN = process.execPath;

function run(args: string[], cwd = HERE): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(BUN, [CHECK, ...args], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, NO_COLOR: "1", OMZ_API_KEY: "" } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("a live run without --migrations-db", () => {
  test("is reported as a skip, so it never reads as a full pass", () => {
    expect(migrationsNotRead({ live: "https://h:1", migrationsDb: undefined })?.skipped).toEqual([
      { id: "migrations-db", reason: "--live without --migrations-db: the server's applied migrations were not checked" },
    ]);
    expect(migrationsNotRead({ live: "https://h:1", migrationsDb: "postgres://u@h/db" })).toBeUndefined();
    expect(migrationsNotRead({ live: undefined, migrationsDb: undefined })).toBeUndefined();
  });
});

describe("arguments", () => {
  test("values, --flag=value, repeats and environment defaults", () => {
    const a = parseArgs(["--openapi", "x.json", "--module=people", "--mcp", "a", "--mcp", "b", "--timeout", "5", "--strict-text"], { OMZ_API_KEY: "omz_k_env" });
    expect(a).toMatchObject({ openapi: "x.json", module: "people", mcp: ["a", "b"], timeout: 5, strictWording: true, token: "omz_k_env" });
    expect(parseArgs(["--cli", "x", "--strict-wording"], {}).strictWording).toBe(true);
    expect(parseArgs(["--cli", "x"], {}).strictWording).toBe(false);
    expect(parseArgs(["--live", "https://h:1", "--token", "t"], { OMZ_API_KEY: "omz_k_env" }).token).toBe("t");
    expect(parseArgs(["--help"], {}).help).toBe(true);
    expect(parseArgs(["-h"], {}).help).toBe(true);
    expect(parseArgs(["--openapi", "x", "--token=-abc"], {}).token).toBe("-abc");
    const many = parseArgs(["--mcp-frames", "a", "--mcp-frames=b", "--actual-version", "1", "--actual-version", "2", "--cli", "c", "--cases", "^h", "--no-mcp-frames", "--keep-scratch", "--insecure", "--json", "--errors-only", "--verbose", "--golden", "g"], {});
    expect(many).toMatchObject({ mcpFrames: ["a", "b"], versions: ["1", "2"], cases: /^h/, noMcpFrames: true, keepScratch: true, insecure: true, json: true, errorsOnly: true, verbose: true });
    expect(many.golden.endsWith("/g")).toBe(true);
    expect(parseArgs(["--cli", "x"], {})).toMatchObject({ against: "default", timeout: 30, mcp: [], mcpFrames: [], versions: [], json: false, insecure: false, help: false });
  });

  test("usage errors", () => {
    const bad: [string[], string][] = [
      [[], "nothing to check"],
      [["--frobnicate"], "Unknown option '--frobnicate'"],
      [["--openapi"], "Option '--openapi <value>' argument missing"],
      [["--openapi", "x", "extra"], "Unexpected argument 'extra'"],
      [["--openapi", "x", "--", "extra"], "Unexpected argument 'extra'"],
      // Stricter than a hand-written parser: a value starting with "-" needs the = form, flags take no value.
      [["--openapi", "x", "--token", "-abc"], "argument is ambiguous"],
      [["--openapi", "x", "--json=1"], "Option '--json' does not take an argument"],
      [["--module", "people", "--mcp", "x"], "--module applies to --openapi or --live"],
      [["--openapi", "x", "--against", "module"], "--against module needs --module <id>"],
      [["--live", "h:1"], "--live needs an http(s) URL"],
      [["--openapi", "x", "--timeout", "0"], "--timeout: not a positive number"],
      [["--cli", "x", "--cases", "("], "--cases:"],
      [["--openapi", "x", "--server-config", "s"], "--server-config applies to --cli"],
    ];
    for (const [argv, message] of bad) {
      expect(() => parseArgs(argv, {})).toThrow(UsageError);
      expect(() => parseArgs(argv, {})).toThrow(message);
    }
  });
});

describe("the command", () => {
  let golden = "";
  let scratch = "";

  beforeAll(() => {
    // A golden directory made of the fixtures.
    golden = mkdtempSync(join(tmpdir(), "omz-parity-golden-"));
    scratch = mkdtempSync(join(tmpdir(), "omz-parity-check-"));
    cpSync(join(FIXTURES, "openapi-small.json"), join(golden, "openapi.json"));
    cpSync(join(FIXTURES, "mcp-golden.json"), join(golden, "mcp-tools.json"));
    cpSync(join(FIXTURES, "migrations-golden.json"), join(golden, "migrations.json"));
    mkdirSync(join(golden, "cli"));
    cpSync(join(FIXTURES, "cli"), join(golden, "cli"), { recursive: true });
  });

  afterAll(() => {
    rmSync(golden, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });

  test("--help exits 0 and documents every check", () => {
    const r = run(["--help"]);
    expect(r.code).toBe(0);
    for (const flag of ["--openapi", "--module", "--against", "--strict-wording", "--strict-text", "Alias of --strict-wording", "BEHAVIOUR", "WORDING", "--mcp", "--cli", "--server-profile", "--migrations", "--migrations-db", "--live", "--token", "--insecure", "--fingerprint", "--json", "Examples:"]) {
      expect(r.stdout).toContain(flag);
    }
  });

  test("a usage error exits 2", () => {
    const r = run(["--nope"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Unknown option '--nope'");
    const missing = run(["--openapi", join(FIXTURES, "openapi-small.json"), "--golden", scratch]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("does not exist");
  });

  test("everything matching exits 0, from any working directory", () => {
    const r = run(
      [
        "--golden",
        golden,
        "--openapi",
        join(FIXTURES, "openapi-small.json"),
        "--mcp",
        `'${BUN}' '${join(FIXTURES, "fake-mcp.ts")}'`,
        "--cli",
        `'${BUN}' '${join(FIXTURES, "fake-omzero.ts")}'`,
        "--migrations",
        join(FIXTURES, "migrations"),
      ],
      "/",
    );
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("parity: MATCH");
    expect(r.stdout).toContain("skipped 2:");
  });

  test("a mismatch exits 1; --json is machine-readable", () => {
    const doc = JSON.parse(readFileSync(join(FIXTURES, "openapi-small.json"), "utf8"));
    doc.paths["/api/v1/people"].get.parameters[1].required = true;
    const file = join(scratch, "changed.json");
    writeFileSync(file, JSON.stringify(doc));
    const text = run(["--golden", golden, "--openapi", file]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("✗ parameter query limit required: golden false, actual true");
    const json = run(["--golden", golden, "--openapi", file, "--json"]);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.stdout);
    expect(report).toMatchObject({ ok: false, errors: 1, warnings: 0, behaviour: { errors: 1, warnings: 0 }, wording: { errors: 0, warnings: 0 } });
    expect(report.sections[0].findings[0]).toMatchObject({ field: "parameter query limit required", golden: false, actual: true, class: "behaviour" });
  });

  test("a changed OpenAPI summary fails: the prose is BEHAVIOUR", () => {
    const doc = JSON.parse(readFileSync(join(FIXTURES, "openapi-small.json"), "utf8"));
    doc.paths["/api/v1/people"].get.summary = "Some other words";
    const file = join(scratch, "summary.json");
    writeFileSync(file, JSON.stringify(doc));
    const r = run(["--golden", golden, "--openapi", file, "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, behaviour: { errors: 1 }, wording: { errors: 0, warnings: 0 } });
  });

  test("CLI WORDING is listed apart and passes; --strict-wording (or --strict-text) fails it; --errors-only hides it", () => {
    const cli = ["--golden", golden, "--cli", `FAKE_CLI_VARIANT=reworded '${BUN}' '${join(FIXTURES, "fake-omzero.ts")}'`];
    const text = run(cli);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("== WORDING (release notes)");
    expect(text.stdout).toContain("! stderr (wording): differs after normalization");
    expect(text.stdout).toContain("parity: MATCH — BEHAVIOUR 0 error(s), 2 warning(s) · WORDING 7 difference(s)");
    const quiet = run([...cli, "--errors-only"]);
    expect(quiet.code).toBe(0);
    expect(quiet.stdout).not.toContain("== WORDING");
    const json = JSON.parse(run([...cli, "--json"]).stdout);
    expect(json).toMatchObject({ ok: true, errors: 0, behaviour: { errors: 0, warnings: 2 }, wording: { errors: 0, warnings: 7 } });
    expect(json.sections[0].findings.filter((f: { class: string }) => f.class === "wording")).toHaveLength(7);
    for (const flag of ["--strict-wording", "--strict-text"]) {
      const strict = run([...cli, flag]);
      expect(strict.code).toBe(1);
      expect(strict.stdout).toContain("WORDING 7 difference(s) (7 failing: --strict-wording)");
      expect(strict.stdout).toContain("✗ stderr (wording)");
    }
  }, 60_000);

  test("--cli reads the key cli of golden/added-0.3.0.json and nothing else of it", () => {
    const named = join(golden, "added-0.3.0.json");
    const cli = ["--golden", golden, "--cases", "^help--cat$", "--cli", `FAKE_CLI_VARIANT=extra '${BUN}' '${join(FIXTURES, "fake-omzero.ts")}'`];
    const option = { command: "cat", option: "--verbose", reason: "say more", ref: "v0 abc123" };
    try {
      expect(run(cli).code).toBe(1);
      writeFileSync(named, JSON.stringify({ openapi: { options: [option] } }));
      expect(run(cli).code).toBe(1);
      writeFileSync(named, JSON.stringify({ openapi: {}, cli: { options: [option] } }));
      const ok = run(cli);
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain("cat: added since v0.2.5: --verbose (v0 abc123)");
      writeFileSync(named, JSON.stringify({ cli: { options: [{ command: "cat" }] } }));
      const bad = run(cli);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("added-0.3.0.json");
    } finally {
      rmSync(named, { force: true });
    }
  });

  test("a server that cannot be reached is a failure (exit 1), not a crash", () => {
    const r = run(["--golden", golden, "--openapi", "http://127.0.0.1:1/api/openapi.json", "--timeout", "5"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("could not run");
  });

  test("the real golden against itself, by default and per module: only the named 0.3.0 additions are missing", () => {
    // golden/added-0.3.0.json names what 0.3.0 adds; the v0.2.5 document lacks exactly those (added.test.ts puts them in).
    type Out = { sections: { stats: Record<string, string>; findings: { message?: string }[] }[] };
    // The count follows added-0.3.0.json: a module's additions are expected only where its part is in the document.
    const added = loadOpenApiAdded(join(HERE, "golden"));
    if (added === undefined) throw new Error("golden/added-0.3.0.json has no openapi key");
    const missing = (file: string, module?: string): number => {
      const doc = JSON.parse(readFileSync(join(HERE, "golden", file), "utf8")) as Json;
      return applyOpenApiAdded(doc, doc, added, module).findings.filter((f) => f.message === "named addition missing").length;
    };
    const expectedAll = missing("openapi.json");
    expect(expectedAll).toBeGreaterThan(0);
    const all = run(["--openapi", join(HERE, "golden", "openapi.json"), "--json"], "/");
    expect(all.code).toBe(1);
    const allOut = JSON.parse(all.stdout) as Out;
    expect(allOut.sections[0]?.findings.length).toBe(expectedAll);
    expect(allOut.sections[0]?.findings.every((f) => f.message === "named addition missing")).toBe(true);
    const people = run(["--openapi", join(HERE, "golden", "openapi-people.json"), "--against", "module", "--module", "people", "--json"]);
    expect(people.code).toBe(1);
    const out = JSON.parse(people.stdout) as Out;
    expect(out.sections[0]?.stats.operations).toMatch(/^(\d+) golden \/ \1 actual \/ \1 compared$/);
    const expectedPeople = missing("openapi-people.json", "people");
    expect(expectedPeople).toBeGreaterThan(0);
    expect(out.sections[0]?.findings.map((f) => f.message)).toEqual(Array(expectedPeople).fill("named addition missing"));
  });
});
