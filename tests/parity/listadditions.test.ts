import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs, UsageError } from "./check.ts";
import { asArray, asObject, type Json, type JsonObject } from "./lib/json.ts";
import { listAdditions, parseMigrationSql, renderListing } from "./lib/listadditions.ts";

const HERE = import.meta.dir;
const CHECK = join(HERE, "check.ts");
const GOLDEN = join(HERE, "golden");
const SERVER_SRC = join(HERE, "..", "..", "server", "src");
const BUN = process.execPath;

function run(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(BUN, [CHECK, ...args], { cwd: HERE, encoding: "utf8", timeout: 60000, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function goldenJson(name: string): JsonObject {
  return asObject(JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as Json);
}

function objects(value: Json | undefined): JsonObject[] {
  return asArray(value).map(asObject);
}

describe("the SQL parser", () => {
  test("tables, quoted names and constraint lines", () => {
    const sql = `-- a comment; with a semicolon
      CREATE TABLE IF NOT EXISTS omz.Things (
        id uuid PRIMARY KEY, /* a block; comment */
        "offset" bigint NOT NULL DEFAULT 0 CHECK ("offset" >= 0),
        "Mixed ""Name""" text DEFAULT 'a, b; c',
        amount numeric(18,2),
        PRIMARY KEY (id, "offset"),
        UNIQUE (amount),
        CONSTRAINT things_fk FOREIGN KEY (id) REFERENCES omz.other (id),
        FOREIGN KEY (amount) REFERENCES omz.other (amount),
        CHECK (amount > 0)
      );`;
    expect(parseMigrationSql(sql)).toEqual({
      tables: [{ schema: "omz", table: "things", columns: ["id", "offset", 'Mixed "Name"', "amount"] }],
      columns: [],
      indexes: [],
      unparsed: [],
    });
  });

  test("added columns, indexes, and what it skips", () => {
    const sql = `ALTER TABLE omz.a ADD COLUMN x int, ALTER COLUMN y DROP NOT NULL, ADD COLUMN IF NOT EXISTS "Z" text, ADD CONSTRAINT c UNIQUE (x), ADD w text;
      ALTER TABLE IF EXISTS ONLY omz.b ALTER COLUMN q SET DEFAULT now();
      CREATE UNIQUE INDEX IF NOT EXISTS a_x_key ON omz.a (x) WHERE x IS NOT NULL;
      CREATE INDEX CONCURRENTLY a_w_idx ON ONLY omz.a USING btree (w);
      INSERT INTO omz.a (x) VALUES (1);
      CREATE INDEX ON omz.a (x);
      CREATE FUNCTION omz.f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql;`;
    const parsed = parseMigrationSql(sql);
    expect(parsed.tables).toEqual([]);
    expect(parsed.columns).toEqual([
      { schema: "omz", table: "a", column: "x" },
      { schema: "omz", table: "a", column: "Z" },
      { schema: "omz", table: "a", column: "w" },
    ]);
    expect(parsed.indexes).toEqual([
      { schema: "omz", table: "a", index: "a_x_key" },
      { schema: "omz", table: "a", index: "a_w_idx" },
    ]);
    expect(parsed.unparsed).toEqual(["CREATE INDEX ON omz . a ( x )", "CREATE FUNCTION omz . f ( ) RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql"]);
  });
});

describe("--list-additions on the real golden files and migrations", () => {
  let first: JsonObject = {};
  let out = "";
  let scratch = "";

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "omz-parity-list-"));
    out = join(scratch, "additions.json");
    const r = run(["--list-additions", "--out", out]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    first = asObject(JSON.parse(readFileSync(out, "utf8")) as Json);
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  test("two runs print the same bytes", () => {
    const again = run(["--list-additions", "--migrations", SERVER_SRC]);
    expect(again.code).toBe(0);
    expect(again.stdout).toBe(readFileSync(out, "utf8"));
    const direct = listAdditions({ golden: GOLDEN, migrations: SERVER_SRC });
    expect(renderListing(direct.doc)).toBe(again.stdout);
    expect(direct.ok).toBe(true);
    expect(first.format).toBe(1);
    expect(first.missing_files).toEqual([]);
    expect(first.unparsed_statements).toEqual([]);
  });

  test("every added migration is listed", () => {
    const pinned = objects(goldenJson("migrations-added.json").migrations);
    const listed = objects(first.migrations);
    expect(listed.map((m) => m.version)).toEqual(pinned.map((m) => m.version).toSorted((a, b) => Number(a) - Number(b)));
    for (const m of pinned) expect(listed).toContainEqual(expect.objectContaining({ crate: m.crate, version: m.version, file: m.file, sha384: m.sha384 }));
  });

  test("each migration that creates tables has them, with their columns and indexes", () => {
    const tables = objects(first.tables);
    for (const version of [12001, 17001, 18000, 18001, 19000]) expect(tables.some((t) => t.migration === version)).toBe(true);
    // server/src/modules/expenses/migrations/19000_expenses.sql
    expect(tables.filter((t) => t.migration === 19000).map((t) => t.table)).toEqual(["expenses_categories", "expenses_items", "expenses_receipts"]);
    expect(tables).toContainEqual({
      schema: "omz",
      table: "expenses_receipts",
      migration: 19000,
      columns: ["id", "expense_id", "name", "content_type", "size", "bytes", "created_by", "created_at"],
      indexes: ["expenses_receipts_expense_idx"],
    });
    // server/src/modules/tasks/migrations/12001_tasks_assignees.sql: the PRIMARY KEY line is no column.
    expect(tables).toContainEqual({ schema: "omz", table: "tasks_assignees", migration: 12001, columns: ["task_id", "project_id", "person_id", "position"], indexes: ["tasks_assignees_person"] });
    // 18001 quotes the column "update"; 18002 adds reason to the table 18000 made, with a unique index.
    expect(asArray(tables.find((t) => t.table === "drive_live_updates")?.columns)).toContain("update");
    const handovers = tables.find((t) => t.table === "drive_handovers");
    expect(asArray(handovers?.columns).at(-1)).toBe("reason");
    expect(asArray(handovers?.indexes)).toContain("drive_handovers_pending_key");
  });

  test("columns added to v0.2.5 tables, and every index", () => {
    expect(first.columns).toEqual([
      { schema: "omz", table: "audit_log", column: "xact", migration: 1001 },
      { schema: "omz", table: "services_modules", column: "events_position", migration: 11001 },
    ]);
    const indexes = objects(first.indexes);
    expect(indexes).toContainEqual({ schema: "omz", table: "audit_log", index: "audit_log_xact_idx", migration: 1001 });
    expect(indexes).toContainEqual({ schema: "omz", table: "drive_handovers", index: "drive_handovers_pending_key", migration: 18002 });
    expect(indexes.length).toBe(15);
  });

  test("the CLI, MCP and OpenAPI parts follow golden/added-0.3.0.json", () => {
    const added = goldenJson("added-0.3.0.json");
    const cli = asObject(first.cli);
    expect(objects(cli.commands)).toContainEqual({ command: "setup retry", after: "setup status", builtin: true });
    expect(objects(cli.commands).length).toBe(asArray(asObject(added.cli).commands).length);
    const mcp = asObject(first.mcp);
    expect(asArray(mcp.tools).length).toBe(asArray(asObject(added.mcp_tools).tools).length);
    expect(objects(mcp.properties)).toContainEqual({ tool: "people_delete", property: "/inputSchema/properties/receiver" });
    const openapi = asObject(first.openapi);
    expect(objects(openapi.operations).length).toBe(asArray(mcp.tools).length);
    expect(objects(openapi.paths)).toContainEqual({ path: "/api/v1/audit", module: "audit", operations: { get: "audit.list" } });
    expect(openapi.modules_added).toEqual(["audit", "crm", "drive", "expenses"]);
    for (const entry of [...objects(cli.commands), ...objects(cli.options), ...objects(cli.rows), ...objects(first.migrations), ...objects(first.mcp_frames)]) {
      expect(Object.keys(entry)).not.toContain("reason");
      expect(Object.keys(entry)).not.toContain("ref");
    }
  });
});

describe("sub-keys the list does not map", () => {
  test("pass through as sorted lists under their own name, without prose", () => {
    const golden = mkdtempSync(join(tmpdir(), "omz-parity-list-golden-"));
    try {
      const added = goldenJson("added-0.3.0.json");
      const cli = asObject(added.cli);
      cli.changes = [
        { command: "setup status", change: "b", reason: "why", ref: "r" },
        { command: "login", change: "a", reason: "why", ref: "r" },
      ];
      asObject(added.mcp_tools).renamed = { zeta: "z2", alpha: "a2" };
      asObject(added.mcp_frames).replace = [{ scenario: "http--script", frame: 7, reason: "why" }];
      asObject(asObject(asObject(added.openapi).modules).people).operations = [{ operationId: "people.extra", method: "get", path: "/api/v1/people/x" }];
      asObject(asObject(asObject(added.openapi).modules).people).headers = ["X-B", "X-A"];
      added.web = ["b", "a"];
      added.migrations = ["m"];
      writeFileSync(join(golden, "added-0.3.0.json"), JSON.stringify(added));
      cpSync(join(GOLDEN, "migrations-added.json"), join(golden, "migrations-added.json"));
      const doc = listAdditions({ golden, migrations: SERVER_SRC }).doc;
      expect(asObject(doc.cli).changes).toEqual([
        { change: "a", command: "login" },
        { change: "b", command: "setup status" },
      ]);
      expect(asObject(doc.mcp).renamed).toEqual([
        { key: "alpha", value: "a2" },
        { key: "zeta", value: "z2" },
      ]);
      expect(objects(doc.mcp_frames)).toContainEqual({ kind: "replace", frame: 7, scenario: "http--script" });
      expect(objects(asObject(doc.openapi).operations)).toContainEqual({ method: "get", operationId: "people.extra", path: "/api/v1/people/x", module: "people" });
      expect(asObject(doc.openapi).headers).toEqual([
        { value: "X-A", module: "people" },
        { value: "X-B", module: "people" },
      ]);
      expect(doc.web).toEqual(["a", "b"]);
      expect(doc.added_migrations).toEqual(["m"]);
      expect(objects(doc.migrations).length).toBe(asArray(goldenJson("migrations-added.json").migrations).length);
    } finally {
      rmSync(golden, { recursive: true, force: true });
    }
  });
});

describe("usage and missing files", () => {
  test("--list-additions takes no check mode, and --out needs it", () => {
    for (const flag of [
      ["--openapi", "x"],
      ["--mcp", "x"],
      ["--cli", "x"],
      ["--live", "https://example.com"],
    ]) {
      expect(() => parseArgs(["--list-additions", ...flag], {})).toThrow(UsageError);
      expect(() => parseArgs(["--list-additions", ...flag], {})).toThrow(`--list-additions does not combine with ${flag[0]}`);
    }
    expect(() => parseArgs(["--out", "x.json", "--openapi", "x"], {})).toThrow("--out applies to --list-additions");
    expect(parseArgs(["--list-additions", "--migrations", "d"], {})).toMatchObject({ listAdditions: true, migrations: "d" });
    const r = run(["--list-additions", "--cli", "x"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--list-additions does not combine with --cli");
    expect(run(["--help"]).stdout).toContain("--list-additions");
  });

  test("a missing migration file is listed and exits 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-parity-list-src-"));
    try {
      mkdirSync(join(dir, "modules", "expenses", "migrations"), { recursive: true });
      cpSync(join(SERVER_SRC, "modules", "expenses", "migrations", "19000_expenses.sql"), join(dir, "modules", "expenses", "migrations", "19000_expenses.sql"));
      const r = run(["--list-additions", "--migrations", dir]);
      expect(r.code).toBe(1);
      const doc = asObject(JSON.parse(r.stdout) as Json);
      expect(asArray(doc.missing_files)).not.toContain("19000_expenses.sql");
      expect(asArray(doc.missing_files)).toContain("18000_drive.sql");
      expect(asArray(doc.missing_files).length).toBe(asArray(goldenJson("migrations-added.json").migrations).length - 1);
      expect(objects(doc.tables).map((t) => t.table)).toEqual(["expenses_categories", "expenses_items", "expenses_receipts"]);
      expect(r.stderr).toContain("missing_files");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
