import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import type { Sql } from "postgres";

import { MigrateError, Migrator, lockId, runMigrations } from "./migrate.ts";
import { MIGRATOR } from "./migrations/index.ts";

const CORE_FILE = join(import.meta.dir, "migrations", "1000_core.sql");
const TABLE = "omz._sqlx_migrations";

/// The statements sqlx-postgres 0.9 runs, copied by hand from its source; checked against that source below
/// when a cargo registry holds it.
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

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL`.
interface TempDb {
  admin: Sql;
  name: string;
  url: string;
}

async function createDb(): Promise<TempDb | null> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (!base) {
    console.error("skipped: OMZ_TEST_DATABASE_URL is not set");
    return null;
  }
  const admin = postgres(base, { max: 1, onnotice: () => {} });
  const name = `omz_t_${randomBytes(16).toString("hex")}`;
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  return { admin, name, url: url.toString() };
}

/// As core's `TempDb.drop`: end the test role's own sessions, then a plain drop (FORCE cannot end an
/// autovacuum worker without superuser or `pg_signal_backend`).
async function dropDb(temp: TempDb): Promise<void> {
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await temp.admin.unsafe(
          "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity " +
            "WHERE datname = $1 AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE')",
          [temp.name],
        );
        await temp.admin.unsafe(`DROP DATABASE IF EXISTS ${temp.name}`);
        return;
      } catch (error) {
        if (attempt >= 50) throw error;
        await Bun.sleep(100);
      }
    }
  } finally {
    await temp.admin.end();
  }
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
  const temp = await createDb();
  if (temp === null) {
    return;
  }
  const sql = connect(temp.url);
  try {
    await body(sql, temp);
  } finally {
    await sql.end();
    await dropDb(temp);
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

/// The sqlx-postgres 0.9.1 migration source, when a cargo registry on this machine holds it.
function sqlxPostgresSource(): string | null {
  const registry = join(process.env["CARGO_HOME"] ?? join(homedir(), ".cargo"), "registry", "src");
  if (!existsSync(registry)) {
    return null;
  }
  for (const index of readdirSync(registry)) {
    const file = join(registry, index, "sqlx-postgres-0.9.1", "src", "migrate.rs");
    if (existsSync(file)) {
      return readFileSync(file, "utf8");
    }
  }
  return null;
}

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

  test("core's embedded migration is the file, byte for byte", () => {
    const bytes = readFileSync(CORE_FILE);
    expect(MIGRATOR.migrations).toHaveLength(1);
    const [core] = MIGRATOR.migrations;
    expect(core?.version).toBe(1000);
    expect(core?.description).toBe("core");
    expect(core?.noTx).toBe(false);
    expect(Buffer.from(core?.sql ?? "", "utf8").equals(bytes)).toBe(true);
    expect(core?.checksum).toEqual(sha384(bytes));
  });

  test("the lock id is sqlx-postgres's: CRC-32 of the database name times 0x3d32ad9e", () => {
    for (const name of ["postgres", "omz", "omz_t_0123456789abcdef", "ünïcode"]) {
      expect(lockId(name)).toBe(0x3d32ad9en * BigInt(crc32(Buffer.from(name, "utf8"))));
    }
    expect(lockId("123456789")).toBe(0x3d32ad9en * 0xcbf43926n);
  });

  test("the statements are sqlx-postgres's, byte for byte", () => {
    const source = sqlxPostgresSource();
    if (source === null) {
      console.error("skipped: sqlx-postgres 0.9.1 source not found");
      return;
    }
    const literals = new Set<string>();
    for (const match of source.matchAll(/r#"([\s\S]*?)"#/g)) {
      literals.add(match[1] ?? "");
    }
    for (const match of source.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
      literals.add(match[1] ?? "");
    }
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
    expect(source).toContain("0x3d32ad9e * (CRC_IEEE.checksum(database_name.as_bytes()) as i64)");
    expect(source).toContain("crc::Crc::<u32>::new(&crc::CRC_32_ISO_HDLC)");
  });
});

describe("running migrations", () => {
  test("migrations no module knows any more are left alone", async () => {
    await withDb(async (sql) => {
      const dir = await tempDir({ "99000_extra.sql": "CREATE TABLE omz.extra (id int)" });
      try {
        const extra = await Migrator.fromDir(dir);
        await runMigrations(sql, [MIGRATOR, extra]);
        expect(await versions(sql)).toEqual(["1000", "99000"]);
        await runMigrations(sql, [MIGRATOR]);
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
      await runMigrations(sql, [MIGRATOR]);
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
      const constraints = await sql.unsafe(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = 'omz._sqlx_migrations'::regclass ORDER BY conname`,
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
    const temp = await createDb();
    if (temp === null) {
      return;
    }
    const log: Statement[] = [];
    const sql = connect(temp.url, log);
    try {
      const lock = lockId(temp.name);
      const [core] = MIGRATOR.migrations;
      await runMigrations(sql, [MIGRATOR]);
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
        "SELECT current_database()",
        "SELECT pg_advisory_unlock($1)",
      ]);
      expect(log[1]?.params).toEqual([lock]);
      expect(log[8]?.params).toEqual([1000n, "core", core?.checksum]);
      expect(log[10]?.params[1]).toBe(1000n);
      expect(log[10]?.params[0] as bigint).toBeGreaterThan(0n);
      expect(log[12]?.params).toEqual([lock]);
      expect(new Set(log.map((s) => s.conn)).size).toBe(1);

      log.length = 0;
      await runMigrations(sql, [MIGRATOR]);
      expect(log.map((s) => s.text)).toEqual([
        "SELECT current_database()",
        "SELECT pg_advisory_lock($1)",
        "CREATE SCHEMA IF NOT EXISTS omz;",
        CREATE_TABLE,
        DIRTY,
        APPLIED,
        "SELECT current_database()",
        "SELECT pg_advisory_unlock($1)",
      ]);
    } finally {
      await sql.end();
      await dropDb(temp);
    }
  });

  test("running again is a no-op", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [MIGRATOR]);
      const snapshot = `SELECT version, description, installed_on::text AS installed_on, success, checksum, execution_time
                        FROM ${TABLE} ORDER BY version`;
      const before = await sql.unsafe(snapshot);
      await runMigrations(sql, [MIGRATOR]);
      await runMigrations(sql, [MIGRATOR]);
      expect(await sql.unsafe(snapshot)).toEqual(before);
    });
  });

  test("a changed migration that was applied fails with version_mismatch", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [MIGRATOR]);
      const [core] = MIGRATOR.migrations;
      const changed = Migrator.fromFiles({ "1000_core.sql": `${core?.sql ?? ""}\n-- changed` });
      const error = migrationError(await runMigrations(sql, [changed]).catch((e: unknown) => e));
      expect(error.kind).toBe("version_mismatch");
      expect(error.version).toBe(1000);
      expect(error.message).toBe("migration 1000 was previously applied but has been modified");
      expect(await advisoryLocks(sql)).toBe(0);
    });
  });

  test("a dirty migration row fails the run", async () => {
    await withDb(async (sql) => {
      await runMigrations(sql, [MIGRATOR]);
      await sql.unsafe(`UPDATE ${TABLE} SET success = false WHERE version = 1000`);
      const error = migrationError(await runMigrations(sql, [MIGRATOR]).catch((e: unknown) => e));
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
      const error = migrationError(await runMigrations(sql, [MIGRATOR, broken]).catch((e: unknown) => e));
      expect(error.kind).toBe("execute");
      expect(error.version).toBe(99000);
      expect(error.message).toStartWith(
        'while executing migration 99000: error returned from database: relation "omz.missing" does not exist at line ',
      );
      expect(await versions(sql)).toEqual(["1000"]);
      const [half] = await sql.unsafe("SELECT to_regclass('omz.half') AS t");
      expect(half?.["t"]).toBeNull();
      expect(await advisoryLocks(sql)).toBe(0);

      const fixed = Migrator.fromFiles({ "99000_broken.sql": "CREATE TABLE omz.half (id int);" });
      await runMigrations(sql, [MIGRATOR, fixed]);
      expect(await versions(sql)).toEqual(["1000", "99000"]);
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
        await Promise.all([runMigrations(sql, [MIGRATOR, slow]), runMigrations(other, [MIGRATOR, slow])]);
        expect(await versions(sql)).toEqual(["1000", "99000"]);
      } finally {
        await other.end();
      }
    });
  });

  test("a database sqlx migrated upgrades in place", async () => {
    await withDb(async (sql) => {
      // The state sqlx leaves: schema, table, the core migration and its row.
      const [core] = MIGRATOR.migrations;
      await sql.unsafe("CREATE SCHEMA IF NOT EXISTS omz;");
      await sql.unsafe(CREATE_TABLE);
      await sql.unsafe(core?.sql ?? "");
      await sql.unsafe(INSERT, [sql.typed(1000n, 20), "core", sha384(readFileSync(CORE_FILE))]);
      await sql.unsafe(UPDATE, [sql.typed(123456n, 20), sql.typed(1000n, 20)]);
      const extra = Migrator.fromFiles({ "99000_extra.sql": "CREATE TABLE omz.extra (id int)" });
      await runMigrations(sql, [MIGRATOR, extra]);
      const rows = await sql.unsafe(`SELECT version, execution_time FROM ${TABLE} ORDER BY version`);
      expect(rows.map((r) => [r["version"], r["execution_time"]])).toEqual([
        ["1000", "123456"],
        ["99000", expect.any(String)],
      ]);
    });
  });
});

describe("parity golden", () => {
  test("core's migration matches the v0.2.5 golden (version, description, SHA-384)", async () => {
    const golden = (await Bun.file(new URL("../../../tests/parity/golden/migrations.json", import.meta.url)).json()) as {
      migrations: { crate: string; version: number; description: string; sha384: string; no_tx: boolean }[];
    };
    const core = golden.migrations.filter((m) => m.crate === "omz-core");
    expect(
      MIGRATOR.migrations.map((m) => ({
        version: m.version,
        description: m.description,
        sha384: Buffer.from(m.checksum).toString("hex"),
        no_tx: m.noTx,
      })),
    ).toEqual(core.map((m) => ({ version: m.version, description: m.description, sha384: m.sha384, no_tx: m.no_tx })));
  });
});
