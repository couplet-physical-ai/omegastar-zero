/// The migration runner. It reads and writes the same tracking table, with the same statements, as
/// sqlx 0.9 (`sqlx-core` migrator plus the `sqlx-postgres` driver), so a database migrated by either
/// one upgrades in place under the other.

import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Parameter, ReservedSql, Sql } from "postgres";

/// The schema that holds every table and the shared migrations table.
const SCHEMA = "omz";
/// The one table that tracks the migrations of core and of every module.
const TABLE = `${SCHEMA}._sqlx_migrations`;

/// One migration file: `<version>_<description>.sql`.
export interface Migration {
  version: number;
  description: string;
  sql: string;
  /// SHA-384 of the file's UTF-8 bytes.
  checksum: Uint8Array;
  /// The file starts with `-- no-transaction`, so it runs outside a transaction.
  noTx: boolean;
}

/// Why a migration run failed, with sqlx's messages.
export class MigrateError extends Error {
  readonly kind: "dirty" | "version_mismatch" | "execute" | "other";
  readonly version?: number;

  constructor(
    kind: MigrateError["kind"],
    message: string,
    options: { version?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MigrateError";
    this.kind = kind;
    if (options.version !== undefined) {
      this.version = options.version;
    }
  }
}

/// A set of migrations ordered by version.
export class Migrator {
  readonly migrations: Migration[];

  constructor(migrations: Migration[]) {
    this.migrations = migrations.toSorted((a, b) => a.version - b.version);
  }

  /// Builds the migrations from file names and contents, the way sqlx resolves a migrations directory.
  /// Throws on a name that is not `<VERSION>_<DESCRIPTION>.sql`.
  static fromFiles(files: Record<string, string>): Migrator {
    const migrations: Migration[] = [];
    for (const [fileName, sql] of Object.entries(files)) {
      const migration = parseFile(fileName, sql);
      if (migration !== null) {
        migrations.push(migration);
      }
    }
    return new Migrator(migrations);
  }

  /// Reads every `*.sql` file of `dir`. Other files are ignored, as sqlx does.
  static async fromDir(dir: string): Promise<Migrator> {
    const path = await realpath(dir).catch((error: unknown) => {
      throw resolveError(`error canonicalizing path ${dir}`, error);
    });
    const entries = await readdir(path).catch((error: unknown) => {
      throw resolveError(`error reading migration directory ${path}`, error);
    });
    const files: Record<string, string> = {};
    for (const name of entries.toSorted()) {
      const entryPath = join(path, name);
      const metadata = await stat(entryPath).catch((error: unknown) => {
        throw resolveError(`error getting metadata of migration path ${entryPath}`, error);
      });
      if (!metadata.isFile() || !name.endsWith(".sql")) {
        continue;
      }
      const bytes = await readFile(entryPath);
      try {
        files[name] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch (error) {
        throw resolveError(
          `error reading contents of migration ${entryPath}: stream did not contain valid UTF-8`,
          error,
        );
      }
    }
    return Migrator.fromFiles(files);
  }
}

/// Applies every pending migration of `migrators` as one set, ordered by version.
/// One table, `omz._sqlx_migrations`, tracks them all.
/// Applied versions that no migrator lists, such as those of a removed module, do not fail the run.
export async function runMigrations(sql: Sql, migrators: Migrator[]): Promise<void> {
  const migrations = new Migrator(migrators.flatMap((migrator) => migrator.migrations)).migrations;
  // The advisory lock belongs to a session, so every statement runs on one reserved connection.
  const conn = await sql.reserve().catch((error: unknown) => {
    throw executeError(error);
  });
  let locked = false;
  try {
    await run(conn, "SELECT pg_advisory_lock($1)", [int8(conn, await currentLockId(conn))]);
    locked = true;

    await run(conn, `CREATE SCHEMA IF NOT EXISTS ${SCHEMA};`);
    await run(conn, CREATE_TABLE);

    const dirty = await run(conn, DIRTY_VERSION);
    if (dirty[0] !== undefined) {
      const version = Number(dirty[0]["version"]);
      throw new MigrateError(
        "dirty",
        `migration ${version} is partially applied; fix and remove row from \`_sqlx_migrations\` table`,
        { version },
      );
    }

    const applied = new Map<bigint, Uint8Array>();
    for (const row of await run(conn, APPLIED)) {
      applied.set(BigInt(row["version"] as string | number | bigint), row["checksum"] as Uint8Array);
    }

    for (const migration of migrations) {
      const checksum = applied.get(BigInt(migration.version));
      if (checksum === undefined) {
        await apply(conn, migration);
      } else if (!sameBytes(checksum, migration.checksum)) {
        throw new MigrateError(
          "version_mismatch",
          `migration ${migration.version} was previously applied but has been modified`,
          { version: migration.version },
        );
      }
    }

    locked = false;
    await unlock(conn);
  } finally {
    // sqlx leaves the lock held when a run fails; releasing it here lets the next run start.
    if (locked) {
      await unlock(conn).catch(() => {});
    }
    conn.release();
  }
}

/// The tracking table, as sqlx-postgres creates it (the text is sqlx's, whitespace included).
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

const DIRTY_VERSION = `SELECT version FROM ${TABLE} WHERE success = false ORDER BY version LIMIT 1`;

const APPLIED = `SELECT version, checksum FROM ${TABLE} ORDER BY version`;

const INSERT = `
    INSERT INTO ${TABLE} ( version, description, success, checksum, execution_time )
    VALUES ( $1, $2, TRUE, $3, -1 )
                `;

const UPDATE_EXECUTION_TIME = `
    UPDATE ${TABLE}
    SET execution_time = $1
    WHERE version = $2
                `;

/// Runs one migration and records it. The script and its row share one transaction, so a migration
/// never runs twice; the execution time, in nanoseconds, is written after the commit.
async function apply(conn: ReservedSql, migration: Migration): Promise<void> {
  const start = process.hrtime.bigint();
  if (migration.noTx) {
    await executeMigration(conn, migration);
  } else {
    await run(conn, "BEGIN");
    try {
      await executeMigration(conn, migration);
      await run(conn, "COMMIT");
    } catch (error) {
      await conn.unsafe("ROLLBACK").catch(() => {});
      throw error;
    }
  }
  const elapsed = process.hrtime.bigint() - start;
  await run(conn, UPDATE_EXECUTION_TIME, [int8(conn, elapsed), int8(conn, BigInt(migration.version))]);
}

async function executeMigration(conn: ReservedSql, migration: Migration): Promise<void> {
  try {
    // No parameters: the simple query protocol, so a file may hold many statements.
    await conn.unsafe(migration.sql);
  } catch (error) {
    throw new MigrateError(
      "execute",
      `while executing migration ${migration.version}: ${sqlxDisplay(error)}`,
      { version: migration.version, cause: error },
    );
  }
  await run(conn, INSERT, [
    int8(conn, BigInt(migration.version)),
    migration.description,
    migration.checksum,
  ]);
}

async function unlock(conn: ReservedSql): Promise<void> {
  await run(conn, "SELECT pg_advisory_unlock($1)", [int8(conn, await currentLockId(conn))]);
}

async function currentLockId(conn: ReservedSql): Promise<bigint> {
  const rows = await run(conn, "SELECT current_database()");
  return lockId(String(Object.values(rows[0] ?? {})[0]));
}

/// sqlx-postgres's lock id for a database: CRC-32 (ISO-HDLC) of its name times 0x3d32ad9e.
export function lockId(databaseName: string): bigint {
  return 0x3d32ad9en * BigInt(crc32(Buffer.from(databaseName, "utf8")));
}

/// A bigint bound as `int8` (OID 20), as sqlx binds an `i64`.
function int8(conn: ReservedSql, value: bigint): Parameter<bigint> {
  return conn.typed(value, 20);
}

/// Runs one bookkeeping statement; a failure becomes sqlx's `while executing migrations` error.
async function run(
  conn: ReservedSql,
  text: string,
  params: (Parameter<bigint> | string | Uint8Array)[] = [],
): Promise<Record<string, unknown>[]> {
  try {
    return await conn.unsafe(text, params);
  } catch (error) {
    throw executeError(error);
  }
}

function executeError(error: unknown): MigrateError {
  return new MigrateError("execute", `while executing migrations: ${sqlxDisplay(error)}`, {
    cause: error,
  });
}

/// The text sqlx prints for a driver error.
function sqlxDisplay(error: unknown): string {
  if (error instanceof Error && error.name === "PostgresError") {
    const line = /^\d+/.exec(String((error as { line?: unknown }).line ?? ""));
    return `error returned from database: ${error.message}${line ? ` at line ${line[0]}` : ""}`;
  }
  return `error communicating with database: ${error instanceof Error ? error.message : String(error)}`;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/// Parses `<VERSION>_<DESCRIPTION>.sql` as sqlx does. Returns null for a down migration, which a run
/// never applies.
function parseFile(fileName: string, sql: string): Migration | null {
  const split = fileName.indexOf("_");
  const prefix = split < 0 ? fileName : fileName.slice(0, split);
  const rest = split < 0 ? null : fileName.slice(split + 1);
  if (rest === null || !rest.endsWith(".sql")) {
    throw resolveError(
      `error parsing migration filename ${JSON.stringify(fileName)}; expected the format \`<VERSION>_<DESCRIPTION>.sql\` (e.g. \`01_foo.sql\`)`,
    );
  }
  const version = parseVersion(prefix);
  if (version === null) {
    throw resolveError(
      `error parsing migration filename ${JSON.stringify(fileName)}; expected integer version prefix (e.g. \`01_foo.sql\`)`,
    );
  }
  if (rest.endsWith(".down.sql")) {
    return null;
  }
  const suffix = rest.endsWith(".up.sql") ? ".up.sql" : ".sql";
  let description = rest;
  while (description.endsWith(suffix)) {
    description = description.slice(0, -suffix.length);
  }
  return {
    version,
    description: description.replaceAll("_", " "),
    sql,
    checksum: new Uint8Array(createHash("sha384").update(sql, "utf8").digest()),
    noTx: sql.startsWith("-- no-transaction"),
  };
}

/// Parses a version as Rust's `i64::from_str` (optional sign, digits only). A JS number holds versions
/// up to 2^53 - 1 exactly, so larger ones, which i64 would still take, are refused too.
function parseVersion(text: string): number | null {
  if (!/^[+-]?[0-9]+$/.test(text)) {
    return null;
  }
  const value = Number(BigInt(text));
  return Number.isSafeInteger(value) ? value : null;
}

function resolveError(message: string, cause?: unknown): MigrateError {
  return new MigrateError("other", `while resolving migrations: ${message}`, { cause });
}
