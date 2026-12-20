import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import postgres from "postgres";
import type { Sql } from "postgres";

import { MigrateError, Migrator, lockId, runMigrations } from "./migrate.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { TempDb } from "./testing.ts";

const CORE_FILE = join(import.meta.dir, "migrations", "1000_core.sql");
const XACT_FILE = join(import.meta.dir, "migrations", "1001_audit_xact.sql");
/** Core's first migration alone: the runner's statements below are those of one migration. */
const CORE = Migrator.fromFiles({ "1000_core.sql": readFileSync(CORE_FILE, "utf8") });
const TABLE = "omz._sqlx_migrations";

/// The statements are copied by hand from sqlx-postgres 0.9's source.
/// Tests compare them with source literals in `testdata/migrate/sqlx-postgres-0.9.1-literals.json`.
const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
    version BIGINT PRIMARY KEY,
    description TEXT NOT NULL,
    installed_on TIMESTAMPTZ NOT NULL DEFAULT now(),
    success BOOLEAN NOT NULL,
    checksum BYTEA NOT NULL,
    execution_time BIGINT NOT NULL
);
                `;
const INSERT = `
    INSERT INTO ${TABLE} ( version, description, success, checksum, execution_time )
    VALUES ( $1, $2, TRUE, $3, -1 )
                `;
const UPDATE = `
    UPDATE ${TABLE}
    SET execution_time = $1
    WHERE version = $2
                `;
const DIRTY = `SELECT version FROM ${TABLE} WHERE success = false ORDER BY version LIMIT 1`;
const APPLIED = `SELECT version, checksum FROM ${TABLE} ORDER BY version`;

function sha384(data: string | Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(createHash("sha384").update(data).digest());
}

function migrationError(error: unknown): MigrateError {
  expect(error).toBeInstanceOf(MigrateError);
  return error as MigrateError;
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

type Statement = { conn: number; text: string; params: unknown[] };

/// A pool like `Db`'s (`search_path = omz`), optionally recording every statement it sends.
function connect(url: string, log?: Statement[]): Sql {
  return postgres(url, {
    max: 4,
    connection: { search_path: "omz" },
    onnotice: () => {},
    ...(log
      ? {
          debug: (conn: number, text: string, params: unknown[]) => {
            // postgres.js reads the array types once per connection; that is the driver, not the runner.
            if (!text.includes("pg_catalog.pg_type")) {
              log.push({ conn, text, params: [...params] });
            }
          },
        }
      : {}),
  });
}

/// Runs `body` against a fresh database, then drops it.
async function withDb(body: (sql: Sql, temp: TempDb) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) {
    return;
  }
  const sql = connect(temp.url);
  try {
    await body(sql, temp);
  } finally {
    await sql.end();
    await temp.drop();
  }
}

async function versions(sql: Sql): Promise<string[]> {
  const rows = await sql.unsafe(`SELECT version FROM ${TABLE} ORDER BY version`);
  return rows.map((row) => String(row["version"]));
}

async function advisoryLocks(sql: Sql): Promise<number> {
  const rows = await sql.unsafe("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
  return Number(rows[0]?.["n"]);
}

async function tempDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omz-migrate-"));
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text);
  }
  return dir;
}

/// The `SQLX` fixture contains every string literal from sqlx-postgres 0.9.1 `src/migrate.rs` and its lock-id lines.
/// The fixture was extracted from the crate source.
const SQLX = JSON.parse(
  readFileSync(join(import.meta.dir, "testdata", "migrate", "sqlx-postgres-0.9.1-literals.json"), "utf8"),
) as { literals: string[]; lockLines: string[] };

/// Bitwise CRC-32 (ISO-HDLC), independent of the zlib one the runner uses.
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

describe("resolving migrations", () => {
  test("file names parse as sqlx parses them", () => {
    const migrator = Migrator.fromFiles({
      "02_add_people_table.sql": "b",
      "1_foo.sql": "a",
      "0010_x.up.sql": "c",
      "0010_x.down.sql": "d",
      "5_a.sql.sql": "",
      "+7_plus.sql": "e",
      "-3_minus.sql": "f",
    });
    expect(migrator.migrations.map((m) => [m.version, m.description, m.sql])).toEqual([
      [-3, "minus", "f"],
      [1, "foo", "a"],
      [2, "add people table", "b"],
      [5, "a", ""],
      [7, "plus", "e"],
      [10, "x", "c"],
    ]);
  });

  test("checksum is the SHA-384 of the file bytes and -- no-transaction opts out", () => {
    const text = "-- no-transaction\nCREATE INDEX CONCURRENTLY i ON t (c); -- é\n";
    const [migration] = Migrator.fromFiles({ "3_index.sql": text, "4_tx.sql": " -- no-transaction" }).migrations;
    expect(migration?.checksum).toEqual(sha384(Buffer.from(text, "utf8")));
    expect(migration?.checksum.length).toBe(48);
    expect(migration?.noTx).toBe(true);
    expect(Migrator.fromFiles({ "4_tx.sql": " -- no-transaction" }).migrations[0]?.noTx).toBe(false);
  });

  test("bad file names are refused", () => {
    for (const [name, message] of [
      ["schema.sql", `error parsing migration filename "schema.sql"; expected the format \`<VERSION>_<DESCRIPTION>.sql\` (e.g. \`01_foo.sql\`)`],
      ["1_foo.txt", `error parsing migration filename "1_foo.txt"; expected the format`],
      ["x_foo.sql", `error parsing migration filename "x_foo.sql"; expected integer version prefix (e.g. \`01_foo.sql\`)`],
      ["_foo.sql", "expected integer version prefix"],
      ["1 _foo.sql", "expected integer version prefix"],
      ["9223372036854775808_big.sql", "expected integer version prefix"],
    ] as const) {
      const error = migrationError(thrown(() => Migrator.fromFiles({ [name]: "SELECT 1" })));
      expect(error.kind).toBe("other");
      expect(error.message).toStartWith("while resolving migrations: ");
      expect(error.message).toContain(message);
    }
  });

  test("a directory resolves its .sql files and ignores the rest", async () => {
    const dir = await tempDir({ "README.md": "these are the migrations", ".gitkeep": "", "1_foo.sql": "create table foo();" });
    await mkdir(join(dir, "2_dir.sql"));
    try {
      const migrator = await Migrator.fromDir(dir);
      expect(migrator.migrations.map((m) => [m.version, m.description])).toEqual([[1, "foo"]]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a .sql file without a version prefix fails the directory", async () => {
    const dir = await tempDir({ "schema.sql": "create table foo();" });
    try {
      const error = migrationError(await Migrator.fromDir(dir).catch((e: unknown) => e));
      expect(error.kind).toBe("other");
      expect(error.message).toContain("schema.sql");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a directory keeps the exact file bytes, byte order mark included", async () => {
    const text = "\uFEFFCREATE TABLE t (id int);\r\n";
    const dir = await tempDir({ "1_bom.sql": text });
    try {
      const [migration] = (await Migrator.fromDir(dir)).migrations;
      expect(migration?.sql).toBe(text);
      expect(migration?.checksum).toEqual(sha384(readFileSync(join(dir, "1_bom.sql"))));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("core's embedded migrations are the files, byte for byte", () => {
    expect(MIGRATOR.migrations.map((m) => [m.version, m.description, m.noTx])).toEqual([
      [1000, "core", false],
      [1001, "audit xact", false],
    ]);
    for (const [file, made] of [
      [CORE_FILE, MIGRATOR.migrations[0]],
      [XACT_FILE, MIGRATOR.migrations[1]],
    ] as const) {
      const bytes = readFileSync(file);
      expect(Buffer.from(made?.sql ?? "", "utf8").equals(bytes)).toBe(true);
      expect(made?.checksum).toEqual(sha384(bytes));
    }
  });

  test("the lock id is sqlx-postgres's: CRC-32 of the database name times 0x3d32ad9e", () => {
    for (const name of ["postgres", "omz", "omz_t_0123456789abcdef", "ünïcode"]) {
      expect(lockId(name)).toBe(0x3d32ad9en * BigInt(crc32(Buffer.from(name, "utf8"))));
    }
    expect(lockId("123456789")).toBe(0x3d32ad9en * 0xcbf43926n);
  });

  test("the statements are sqlx-postgres's, byte for byte", () => {
    const literals = new Set(SQLX.literals);
    const statements = new Set(
      [...literals].map((s) => s.replaceAll("{table_name}", TABLE).replaceAll("{schema_name}", "omz")),
    );
    for (const statement of [
      CREATE_TABLE,
      INSERT,
      UPDATE,
      DIRTY,
      APPLIED,
      "CREATE SCHEMA IF NOT EXISTS omz;",
      "SELECT current_database()",
      "SELECT pg_advisory_lock($1)",
      "SELECT pg_advisory_unlock($1)",
    ]) {
      expect(statements.has(statement)).toBe(true);
    }
    const lock = SQLX.lockLines.join("\n");
    expect(lock).toContain("0x3d32ad9e * (CRC_IEEE.checksum(database_name.as_bytes()) as i64)");
    expect(lock).toContain("crc::Crc::<u32>::new(&crc::CRC_32_ISO_HDLC)");
  });
});

describe("running migrations", () => {
  test("migrations no module knows any more are left alone", async () => {
    await withDb(async (sql) => {
      const dir = await tempDir({ "99000_extra.sql": "CREATE TABLE omz.extra (id int)" });
      try {
        const extra = await Migrator.fromDir(dir);
        await runMigrations(sql, [CORE, extra]);
        expect(await versions(sql)).toEqual(["1000", "99000"]);
        await runMigrations(sql, [CORE]);
        const [row] = await sql.unsafe("SHOW search_path");
        expect(row?.["search_path"]).toBe("omz");
        await sql.unsafe("INSERT INTO extra VALUES (1)");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  test("the tracking table and its rows are what sqlx writes", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      const columns = await sql.unsafe(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = 'omz' AND table_name = '_sqlx_migrations' ORDER BY ordinal_position`,
      );
      expect(columns.map((c) => [c["column_name"], c["data_type"], c["is_nullable"], c["column_default"]])).toEqual([
        ["version", "bigint", "NO", null],
        ["description", "text", "NO", null],
        ["installed_on", "timestamp with time zone", "NO", "now()"],
        ["success", "boolean", "NO", null],
        ["checksum", "bytea", "NO", null],
        ["execution_time", "bigint", "NO", null],
      ]);
      // PostgreSQL 18 also lists each NOT NULL as a constraint (contype 'n'); the columns above already show them.
      const constraints = await sql.unsafe(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = 'omz._sqlx_migrations'::regclass AND contype <> 'n' ORDER BY conname`,
      );
      expect(constraints.map((c) => [c["conname"], c["def"]])).toEqual([
        ["_sqlx_migrations_pkey", "PRIMARY KEY (version)"],
      ]);

      const rows = await sql.unsafe(
        `SELECT version, description, installed_on IS NOT NULL AS installed, success, checksum, execution_time
         FROM ${TABLE}`,
      );
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row?.["version"]).toBe("1000");
      expect(row?.["description"]).toBe("core");
      expect(row?.["installed"]).toBe(true);
      expect(row?.["success"]).toBe(true);
      expect(Uint8Array.from(row?.["checksum"] as Uint8Array)).toEqual(sha384(readFileSync(CORE_FILE)));
      expect(BigInt(row?.["execution_time"] as string)).toBeGreaterThan(0n);
    });
  });

  test("statements run in sqlx's order on one connection", async () => {
    const temp = await TempDb.create();
    if (temp === null) {
      return;
    }
    const log: Statement[] = [];
    const sql = connect(temp.url, log);
    try {
      const lock = lockId(temp.name);
      const [core] = CORE.migrations;
      await runMigrations(sql, [CORE]);
      // sqlx asks for the database name again before it unlocks; the name does not change, so the runner asks once.
      expect(log.map((s) => s.text)).toEqual([
        "SELECT current_database()",
        "SELECT pg_advisory_lock($1)",
        "CREATE SCHEMA IF NOT EXISTS omz;",
        CREATE_TABLE,
        DIRTY,
        APPLIED,
        "BEGIN",
        core?.sql ?? "",
        INSERT,
        "COMMIT",
        UPDATE,
        "SELECT pg_advisory_unlock($1)",
      ]);
      expect(log[1]?.params).toEqual([lock]);
      expect(log[8]?.params).toEqual([1000n, "core", core?.checksum]);
      expect(log[10]?.params[1]).toBe(1000n);
      expect(log[10]?.params[0] as bigint).toBeGreaterThan(0n);
      expect(log[11]?.params).toEqual([lock]);
      expect(new Set(log.map((s) => s.conn)).size).toBe(1);

      log.length = 0;
      await runMigrations(sql, [CORE]);
      expect(log.map((s) => s.text)).toEqual([
        "SELECT current_database()",
        "SELECT pg_advisory_lock($1)",
        "CREATE SCHEMA IF NOT EXISTS omz;",
        CREATE_TABLE,
        DIRTY,
        APPLIED,
        "SELECT pg_advisory_unlock($1)",
      ]);
    } finally {
      await sql.end();
      await temp.drop();
    }
  });

  test("running again is a no-op", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      const snapshot = `SELECT version, description, installed_on::text AS installed_on, success, checksum, execution_time
                        FROM ${TABLE} ORDER BY version`;
      const before = await sql.unsafe(snapshot);
      await runMigrations(sql, [CORE]);
      await runMigrations(sql, [CORE]);
      expect(await sql.unsafe(snapshot)).toEqual(before);
    });
  });

  test("a changed migration that was applied fails with version_mismatch", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      const [core] = CORE.migrations;
      const changed = Migrator.fromFiles({ "1000_core.sql": `${core?.sql ?? ""}\n-- changed` });
      const error = migrationError(await runMigrations(sql, [changed]).catch((e: unknown) => e));
      expect(error.kind).toBe("version_mismatch");
      expect(error.version).toBe(1000);
      expect(error.message).toBe("migration 1000 was previously applied but has been modified");
      expect(await advisoryLocks(sql)).toBe(0);
    });
  });

  test("a changed migration names its module and file when the caller names the module", async () => {
    await withDb(async (sql) => {
      const first = Migrator.fromFiles({ "20000_inventory_items.sql": "CREATE TABLE omz.inventory_items (id int);" });
      await runMigrations(sql, [first], new Map([[first, "inventory"]]));
      const changed = Migrator.fromFiles({ "20000_inventory_items.sql": "CREATE TABLE omz.inventory_items (id bigint);" });
      const error = migrationError(await runMigrations(sql, [changed], new Map([[changed, "inventory"]])).catch((e: unknown) => e));
      expect(error.kind).toBe("version_mismatch");
      expect(error.message).toBe(
        "migration 20000 was previously applied but has been modified (module inventory, file 20000_inventory_items.sql)",
      );
    });
  });

  test("a dirty migration row fails the run", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      await sql.unsafe(`UPDATE ${TABLE} SET success = false WHERE version = 1000`);
      const error = migrationError(await runMigrations(sql, [CORE]).catch((e: unknown) => e));
      expect(error.kind).toBe("dirty");
      expect(error.version).toBe(1000);
      expect(error.message).toBe(
        "migration 1000 is partially applied; fix and remove row from `_sqlx_migrations` table",
      );
      expect(await advisoryLocks(sql)).toBe(0);
    });
  });

  test("a failing migration rolls back with its row and releases the lock", async () => {
    await withDb(async (sql) => {
      const broken = Migrator.fromFiles({
        "99000_broken.sql": "CREATE TABLE omz.half (id int);\nSELECT * FROM omz.missing;",
      });
      const error = migrationError(await runMigrations(sql, [CORE, broken]).catch((e: unknown) => e));
      expect(error.kind).toBe("execute");
      expect(error.version).toBe(99000);
      // umzug's text.
      expect(error.message).toBe(
        'Migration 99000 (up) failed: Original error: relation "omz.missing" does not exist',
      );
      expect((error.cause as Error).name).toBe("PostgresError");
      expect(await versions(sql)).toEqual(["1000"]);
      const [half] = await sql.unsafe("SELECT to_regclass('omz.half') AS t");
      expect(half?.["t"]).toBeNull();
      expect(await advisoryLocks(sql)).toBe(0);

      const fixed = Migrator.fromFiles({ "99000_broken.sql": "CREATE TABLE omz.half (id int);" });
      await runMigrations(sql, [CORE, fixed]);
      expect(await versions(sql)).toEqual(["1000", "99000"]);
    });
  });

  test("a migration whose row cannot be written rolls back with it", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      // The file writes its own row first, so the runner's insert of the row fails after the file ran.
      const clash = Migrator.fromFiles({
        "99000_clash.sql":
          "CREATE TABLE omz.clash (id int);\n" +
          `INSERT INTO ${TABLE} (version, description, success, checksum, execution_time) VALUES (99000, 'x', true, '\\x00', 0);`,
      });
      const error = migrationError(await runMigrations(sql, [CORE, clash]).catch((e: unknown) => e));
      expect(error.kind).toBe("execute");
      expect(error.version).toBeUndefined();
      expect(error.message).toContain("_sqlx_migrations_pkey");
      expect(await versions(sql)).toEqual(["1000"]);
      const [clashTable] = await sql.unsafe("SELECT to_regclass('omz.clash') AS t");
      expect(clashTable?.["t"]).toBeNull();
      expect(await advisoryLocks(sql)).toBe(0);
    });
  });

  test("a table that cannot be read fails the run as a MigrateError and releases the lock", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [CORE]);
      await sql.unsafe(`ALTER TABLE ${TABLE} DROP COLUMN checksum`);
      const extra = Migrator.fromFiles({ "99000_extra.sql": "CREATE TABLE omz.extra (id int)" });
      const error = migrationError(await runMigrations(sql, [CORE, extra]).catch((e: unknown) => e));
      expect(error.kind).toBe("execute");
      expect(error.version).toBeUndefined();
      expect(error.message).toBe('column "checksum" does not exist');
      expect(await versions(sql)).toEqual(["1000"]);
      const [extraTable] = await sql.unsafe("SELECT to_regclass('omz.extra') AS t");
      expect(extraTable?.["t"]).toBeNull();
      expect(await advisoryLocks(sql)).toBe(0);
    });
  });

  test("-- no-transaction runs the file outside a transaction", async () => {
    await withDb(async (sql) => {
      const index = "CREATE INDEX CONCURRENTLY extra_id_idx ON omz.extra (id)";
      const table = { "99000_extra.sql": "CREATE TABLE omz.extra (id int)" };
      const inTx = Migrator.fromFiles({ ...table, "99001_index.sql": index });
      const error = migrationError(await runMigrations(sql, [inTx]).catch((e: unknown) => e));
      expect(error.version).toBe(99001);
      expect(error.message).toContain("CREATE INDEX CONCURRENTLY cannot run inside a transaction block");

      const noTx = Migrator.fromFiles({ ...table, "99001_index.sql": `-- no-transaction\n${index}` });
      await runMigrations(sql, [noTx]);
      const rows = await sql.unsafe(`SELECT version, success, execution_time FROM ${TABLE} ORDER BY version`);
      expect(rows.map((r) => [r["version"], r["success"]])).toEqual([
        ["99000", true],
        ["99001", true],
      ]);
      expect(BigInt(rows[1]?.["execution_time"] as string)).toBeGreaterThan(0n);
      const [idx] = await sql.unsafe("SELECT to_regclass('omz.extra_id_idx') IS NOT NULL AS present");
      expect(idx?.["present"]).toBe(true);
    });
  });

  test("concurrent runs wait for each other and apply each migration once", async () => {
    await withDb(async (sql, temp) => {
      const other = connect(temp.url);
      try {
        const slow = Migrator.fromFiles({ "99000_slow.sql": "SELECT pg_sleep(0.3); CREATE TABLE omz.slow (id int);" });
        await Promise.all([runMigrations(sql, [CORE, slow]), runMigrations(other, [CORE, slow])]);
        expect(await versions(sql)).toEqual(["1000", "99000"]);
      } finally {
        await other.end();
      }
    });
  });

  test("a database sqlx migrated upgrades in place", async () => {
    await withDb(async (sql) => {
      // The state sqlx leaves: schema, table, the core migration and its row.
      const [core] = CORE.migrations;
      await sql.unsafe("CREATE SCHEMA IF NOT EXISTS omz;");
      await sql.unsafe(CREATE_TABLE);
      await sql.unsafe(core?.sql ?? "");
      await sql.unsafe(INSERT, [sql.typed(1000n, 20), "core", sha384(readFileSync(CORE_FILE))]);
      await sql.unsafe(UPDATE, [sql.typed(123456n, 20), sql.typed(1000n, 20)]);
      const extra = Migrator.fromFiles({ "99000_extra.sql": "CREATE TABLE omz.extra (id int)" });
      await runMigrations(sql, [CORE, extra]);
      const rows = await sql.unsafe(`SELECT version, execution_time FROM ${TABLE} ORDER BY version`);
      expect(rows.map((r) => [r["version"], r["execution_time"]])).toEqual([
        ["1000", "123456"],
        ["99000", expect.any(String)],
      ]);
    });
  });
});

/// The migrations directories of the source tree, with the crate each belongs to (as the parity checker names them).
function migrationDirs(): { crate: string; dir: string }[] {
  const src = dirname(import.meta.dir);
  const dirs = [{ crate: "omz-core", dir: join(src, "core", "migrations") }];
  for (const module of readdirSync(join(src, "modules")).toSorted()) {
    const dir = join(src, "modules", module, "migrations");
    if (existsSync(dir)) {
      dirs.push({ crate: `omz-${module}`, dir });
    }
  }
  return dirs;
}

/** Migrations added after v0.2.5 on purpose, so the golden does not list them. */
const ADDED_SINCE_025 = new Set(["omz-core 1001", "omz-services 11001"]);

/// The other v0.3.0 migrations, exactly: crate, version, description, SHA-384 and no_tx, as the golden lists them
/// (core's 1001 and services' 11001 are skipped through ADDED_SINCE_025 above). Every other migration must be
/// the v0.2.5 golden's byte for byte.
const ADDED_SINCE_V025: (string | number | boolean)[][] = [
  // 0.3.0: several assignees per task.
  [
    "omz-tasks",
    12001,
    "tasks assignees",
    "384888623564cb4e72fc1f18f7f6c461ad40d897f0fcb84daf881c1fae6c2bae6c9214f3121969bc0764b42390bf105c",
    false,
  ],
  // 0.3.0: NDA and MNDA wording and sends.
  [
    "omz-sign",
    17001,
    "sign nda",
    "ca64d7bdf6443ba9b783ae24f75cd09fcea79ac2a61c3d5e95f58a30d0a5ca56d55b318b2e9aea95704cd1beee6a160b",
    false,
  ],
];

describe("parity golden", () => {
  test("every migrations directory of the tree resolves to the v0.2.5 golden and the named additions", async () => {
    const golden = (await Bun.file(new URL("../../../tests/parity/golden/migrations.json", import.meta.url)).json()) as {
      migrations: { crate: string; version: number; description: string; sha384: string; no_tx: boolean }[];
    };
    // Modules added after v0.2.5 (`drive` and `expenses`, v0.3.0) have no golden and are checked on their own below.
    const known = new Set(golden.migrations.map((m) => m.crate));
    const dirs = migrationDirs().filter((d) => known.has(d.crate));
    const crates = new Set(dirs.map((d) => d.crate));
    const expected = golden.migrations
      .filter((m) => crates.has(m.crate))
      .map((m) => [m.crate, m.version, m.description, m.sha384, m.no_tx])
      .concat(ADDED_SINCE_V025)
      .toSorted((a, b) => Number(a[1]) - Number(b[1]));
    for (const [, version] of ADDED_SINCE_V025) expect(golden.migrations.some((m) => m.version === version)).toBe(false);
    const found: (string | number | boolean)[][] = [];
    const added: string[] = [];
    for (const { crate, dir } of dirs) {
      for (const m of (await Migrator.fromDir(dir)).migrations) {
        if (ADDED_SINCE_025.has(`${crate} ${m.version}`)) {
          added.push(`${crate} ${m.version}`);
          continue;
        }
        found.push([crate, m.version, m.description, Buffer.from(m.checksum).toString("hex"), m.noTx]);
      }
    }
    expect(added.filter((m) => m.startsWith("omz-core "))).toEqual(["omz-core 1001"]);
    expect(found.toSorted((a, b) => Number(a[1]) - Number(b[1]))).toEqual(expected);
    console.error(
      `migrations golden: ${found.length - ADDED_SINCE_V025.length} of ${golden.migrations.length} in this tree, all identical, plus ${ADDED_SINCE_V025.length} added`,
    );
  });

  test("modules added since v0.2.5 bring only their own migration blocks", async () => {
    // 0.3.0: Drive owns 18000 to 18999, Expenses 19000 to 19999 (AGENTS.md).
    for (const [crate, low] of [["omz-drive", 18000], ["omz-expenses", 19000]] as const) {
      const owned: number[] = [];
      for (const { dir } of migrationDirs().filter((d) => d.crate === crate)) for (const m of (await Migrator.fromDir(dir)).migrations) owned.push(m.version);
      expect(owned.length).toBeGreaterThan(0);
      expect(owned.every((v) => v >= low && v <= low + 999)).toBe(true);
    }
  });

  test("core's migration matches the v0.2.5 golden (version, description, SHA-384)", async () => {
    const golden = (await Bun.file(new URL("../../../tests/parity/golden/migrations.json", import.meta.url)).json()) as {
      migrations: { crate: string; version: number; description: string; sha384: string; no_tx: boolean }[];
    };
    const core = golden.migrations.filter((m) => m.crate === "omz-core");
    expect(
      MIGRATOR.migrations.filter((m) => m.version === 1000).map((m) => ({
        version: m.version,
        description: m.description,
        sha384: Buffer.from(m.checksum).toString("hex"),
        no_tx: m.noTx,
      })),
    ).toEqual(core.map((m) => ({ version: m.version, description: m.description, sha384: m.sha384, no_tx: m.no_tx })));
  });
});
