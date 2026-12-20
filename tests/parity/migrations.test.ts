import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import postgres from "postgres";

import { appliedRow, checkMigrationRows, checkMigrations, compareRows, crateOf, goldenMigrations, parseMigrationName, pgpassPassword } from "./lib/migrations.ts";
import { newSection } from "./lib/report.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const golden = goldenMigrations(JSON.parse(readFileSync(join(FIXTURES, "migrations-golden.json"), "utf8")));
const hex = (h: string | undefined) => Buffer.from(h ?? "", "hex");
const field = (v: string) => decodeURIComponent(v).replaceAll("\\", "\\\\").replaceAll(":", "\\:");

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-parity-mig-"));
  cpSync(join(FIXTURES, "migrations"), dir, { recursive: true });
  return dir;
}

describe("migrations", () => {
  test("file names parse as sqlx does", () => {
    expect(parseMigrationName("4000_people_init.sql")).toEqual({ version: 4000, description: "people init", migration_type: "Simple" });
    expect(parseMigrationName("7_a_b.up.sql")).toEqual({ version: 7, description: "a b", migration_type: "ReversibleUp" });
    expect(parseMigrationName("notes.sql")).toBeUndefined();
    expect(parseMigrationName("v1_x.sql")).toBeUndefined();
  });

  test("the crate comes from the Rust or the TypeScript layout", () => {
    expect(crateOf("/r/crates/omz-people/migrations/4000_x.sql")).toBe("omz-people");
    expect(crateOf("/r/server/src/core/migrations/1000_core.sql")).toBe("omz-core");
    expect(crateOf("/r/server/src/modules/vault/migrations/6000_vault.sql")).toBe("omz-vault");
  });

  test("golden accepts the object and the bare array form", () => {
    expect(golden).toHaveLength(3);
    expect(goldenMigrations([{ crate: "c", version: 1, description: "d", file: "1_d.sql", bytes: 1, sha384: "AB" }])[0]?.sha384).toBe("ab");
  });

  test("the fixture directory matches its golden", () => {
    const s = checkMigrations(golden, join(FIXTURES, "migrations"), "golden");
    expect(s.findings).toEqual([]);
    expect(s.stats.migrations).toBe("3 golden / 3 found / 3 matched / 0 of 0 accepted additions");
  });

  test("changed bytes, a renamed file, a lost no-transaction marker and an extra file are reported", () => {
    const dir = copy();
    try {
      const people = join(dir, "crates/omz-people/migrations");
      writeFileSync(join(people, "4000_people_init.sql"), "CREATE TABLE omz.people_people (id uuid PRIMARY KEY);\n");
      writeFileSync(join(people, "4001_people_name_index.sql"), "CREATE INDEX people_name ON omz.people_people (name);\n");
      renameSync(join(dir, "crates/omz-core/migrations/1000_core.sql"), join(dir, "crates/omz-core/migrations/1000_core_schema.sql"));
      writeFileSync(join(people, "4002_extra.sql"), "SELECT 1;\n");
      writeFileSync(join(people, "README.sql"), "-- not a migration\n");
      const s = checkMigrations(golden, dir, "golden");
      const got = s.findings.map((f) => `${f.group[0]} ${f.field}`);
      expect(got).toEqual([
        "crates/omz-people/migrations/README.sql file name",
        "1000 1000_core.sql (omz-core) file",
        "1000 1000_core.sql (omz-core) description",
        "4000 4000_people_init.sql (omz-people) sha384",
        "4000 4000_people_init.sql (omz-people) bytes",
        "4001 4001_people_name_index.sql (omz-people) sha384",
        "4001 4001_people_name_index.sql (omz-people) bytes",
        "4001 4001_people_name_index.sql (omz-people) no_tx",
        "4002 4002_extra.sql file",
      ]);
      expect(s.findings.every((f) => f.severity === "error")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accepted additions: absent is fine, a matching file passes, a changed one fails, others stay extra", () => {
    const text = "ALTER TABLE omz.people_people ADD COLUMN nick text;\n";
    const sha = new Bun.CryptoHasher("sha384").update(text).digest("hex");
    const added = goldenMigrations({
      migrations: [{ crate: "omz-people", version: 4002, description: "people nick", file: "4002_people_nick.sql", bytes: text.length, sha384: sha, no_tx: false, migration_type: "Simple" }],
    });
    expect(checkMigrations(golden, join(FIXTURES, "migrations"), "golden", added).findings).toEqual([]);
    const dir = copy();
    try {
      const people = join(dir, "crates/omz-people/migrations");
      writeFileSync(join(people, "4002_people_nick.sql"), text);
      const ok = checkMigrations(golden, dir, "golden", added);
      expect(ok.findings).toEqual([]);
      expect(ok.stats.migrations).toBe("3 golden / 4 found / 3 matched / 1 of 1 accepted additions");
      writeFileSync(join(people, "4002_people_nick.sql"), "ALTER TABLE omz.people_people ADD COLUMN nick varchar;\n");
      writeFileSync(join(people, "4003_other.sql"), "SELECT 1;\n");
      const bad = checkMigrations(golden, dir, "golden", added);
      expect(bad.findings.map((f) => `${f.severity} ${f.group[0]} ${f.field}`)).toEqual([
        "error 4002 4002_people_nick.sql (omz-people) sha384",
        "error 4002 4002_people_nick.sql (omz-people) bytes",
        "error 4003 4003_other.sql file",
      ]);
      const rows = [
        { version: "1000", description: "core", success: true, checksum: hex(golden[0]?.sha384), execution_time: "1" },
        { version: "4000", description: "people init", success: true, checksum: hex(golden[1]?.sha384), execution_time: "1" },
        { version: "4001", description: golden[2]?.description ?? "", success: true, checksum: hex(golden[2]?.sha384), execution_time: "1" },
        { version: "4002", description: "people nick", success: true, checksum: hex(sha), execution_time: "1" },
      ].map(appliedRow);
      const good = newSection("migrations-db", "t");
      compareRows(golden, rows, good, added);
      expect(good.findings).toEqual([]);
      const changed = newSection("migrations-db", "t");
      compareRows(golden, rows.map((r) => (r.version === 4002 ? { ...r, checksum: "00" } : r)), changed, added);
      expect(changed.findings.map((f) => `${f.severity} ${f.group[0]} ${f.field}`)).toEqual(["error 4002 4002_people_nick.sql (accepted addition) checksum"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("golden/migrations-added.json parses and pins every entry", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "golden", "migrations-added.json"), "utf8"));
    const list = goldenMigrations(raw);
    // v0.3.0's two come first; each later release adds its own entries after them, one per migration file.
    expect(list.map((m) => m.version).slice(0, 2)).toEqual([1001, 11001]);
    expect(new Set(list.map((m) => m.version)).size).toBe(list.length);
    for (const m of list) expect(m.sha384).toMatch(/^[0-9a-f]{96}$/);
    for (const m of raw.migrations) expect(m).toMatchObject({ reason: expect.any(String), ref: expect.any(String) });
  });

  test("a missing directory is a failure, not a crash", () => {
    expect(checkMigrations(golden, join(FIXTURES, "nope"), "golden").failure).toContain("cannot read");
  });

  test("applied rows: description, checksum, success and execution_time", () => {
    const rows = [
      { version: "1000", description: "core", success: true, checksum: hex(golden[0]?.sha384), execution_time: "1200" },
      { version: "4000", description: "people init", success: false, checksum: hex(golden[1]?.sha384), execution_time: "-1" },
      { version: "4001", description: "people index", success: true, checksum: hex("00"), execution_time: "5" },
      { version: "9999", description: "elsewhere", success: true, checksum: null, execution_time: "5" },
    ].map(appliedRow);
    expect(rows[0]).toEqual({ version: 1000, description: "core", success: true, checksum: golden[0]?.sha384 ?? "", executionTime: 1200 });
    const s = newSection("migrations-db", "t");
    compareRows(golden, rows, s);
    expect(s.findings.map((f) => `${f.severity} ${f.group[0]} ${f.field}`)).toEqual([
      "error 4000 4000_people_init.sql success",
      "error 4000 4000_people_init.sql execution_time",
      "error 4001 4001_people_name_index.sql description",
      "error 4001 4001_people_name_index.sql checksum",
      "warning 9999 elsewhere row",
    ]);
    const missing = newSection("migrations-db", "t");
    compareRows(golden, rows.slice(0, 1), missing);
    expect(missing.findings.map((f) => f.message)).toEqual([
      "not applied (no row in omz._sqlx_migrations)",
      "not applied (no row in omz._sqlx_migrations)",
    ]);
  });

  test("a URL without a password takes it from PGPASSFILE, as psql does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-parity-pgpass-"));
    const saved = { file: process.env.PGPASSFILE, password: process.env.PGPASSWORD };
    try {
      const file = join(dir, "pgpass");
      writeFileSync(file, "# comment\ndb.example.com:5432:omz:alice:first\nlocalhost:*:*:bob:sock\\:et\n*:6543:*:*:any\n");
      chmodSync(file, 0o600);
      process.env.PGPASSFILE = file;
      delete process.env.PGPASSWORD;
      expect(await pgpassPassword({ host: "db.example.com", port: 5432, database: "omz", user: "alice" })).toBe("first");
      expect(await pgpassPassword({ host: "/var/run/postgresql", port: 5432, database: "x", user: "bob" })).toBe("sock:et");
      expect(await pgpassPassword({ host: "other.example.com", port: 6543, database: "x", user: "carol" })).toBe("any");
      expect(await pgpassPassword({ host: "db.example.com", port: 5432, database: "other", user: "alice" })).toBeUndefined();
      // PGPASSWORD wins over the file, as in libpq.
      process.env.PGPASSWORD = "env";
      expect(await pgpassPassword({ host: "db.example.com", port: 5432, database: "omz", user: "alice" })).toBeUndefined();
    } finally {
      for (const [key, value] of [["PGPASSFILE", saved.file], ["PGPASSWORD", saved.password]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a database that cannot be reached means the check could not run", async () => {
    const s = await checkMigrationRows(golden, "postgres://parity:secret@127.0.0.1:1/none", "golden", 10);
    expect(s.failure).toStartWith("cannot read omz._sqlx_migrations: ");
    expect(s.title).not.toContain("secret");
    expect(s.findings).toEqual([]);
  });

  test("live: the rows of omz._sqlx_migrations in a native PostgreSQL (OMZ_TEST_DATABASE_URL)", async () => {
    const admin = process.env.OMZ_TEST_DATABASE_URL;
    if (admin === undefined || admin === "") return;
    const name = `parity_mig_${process.pid}_${Date.now()}`;
    const root = postgres(admin, { max: 1, connect_timeout: 10, onnotice: () => {} });
    await root.unsafe(`CREATE DATABASE ${name}`);
    try {
      const url = new URL(admin);
      url.pathname = `/${name}`;
      const db = postgres(url.toString(), { max: 1, connect_timeout: 10, onnotice: () => {} });
      try {
        // The table as sqlx 0.9 creates it.
        await db.unsafe(`CREATE SCHEMA omz;
          CREATE TABLE omz._sqlx_migrations (version BIGINT PRIMARY KEY, description TEXT NOT NULL, installed_on TIMESTAMPTZ NOT NULL DEFAULT now(),
            success BOOLEAN NOT NULL, checksum BYTEA NOT NULL, execution_time BIGINT NOT NULL)`);
        for (const [i, g] of golden.entries()) {
          await db`INSERT INTO omz._sqlx_migrations (version, description, success, checksum, execution_time)
            VALUES (${g.version}, ${g.description}, ${true}, ${Buffer.from(g.sha384, "hex")}, ${1000 + i})`;
        }
      } finally {
        await db.end({ timeout: 5 });
      }
      const s = await checkMigrationRows(golden, url.toString(), "golden", 10);
      expect(s.failure).toBeUndefined();
      expect(s.findings).toEqual([]);
      expect(s.stats.rows).toBe("3 applied / 3 golden");
      if (url.password !== "" && process.env.PGPASSWORD === undefined) {
        // The same URL without its password, which then comes from PGPASSFILE.
        const dir = mkdtempSync(join(tmpdir(), "omz-parity-pgpass-"));
        const saved = process.env.PGPASSFILE;
        try {
          const file = join(dir, "pgpass");
          writeFileSync(file, `*:*:${name}:${field(url.username)}:${field(url.password)}\n`);
          chmodSync(file, 0o600);
          process.env.PGPASSFILE = file;
          url.password = "";
          const viaFile = await checkMigrationRows(golden, url.toString(), "golden", 10);
          expect(viaFile.failure).toBeUndefined();
          expect(viaFile.findings).toEqual([]);
        } finally {
          if (saved === undefined) delete process.env.PGPASSFILE;
          else process.env.PGPASSFILE = saved;
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      await root.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await root.end({ timeout: 5 });
    }
  });
});
