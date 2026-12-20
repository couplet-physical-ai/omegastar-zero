/// The migration runner applies pending migrations with umzug in version order.
/// Its storage uses the sqlx 0.9 tracking table, including the `sqlx-core` migrator and `sqlx-postgres` driver.
/// It reads and writes rows with sqlx statements, allowing either runner to upgrade databases created by the other.
/// The adapter adds sqlx file names and checksums, an advisory lock, and failed-run tracking.
/// One transaction holds each migration and its row.

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Parameter, ReservedSql, Sql } from "postgres";
import type { MigrationParams, UmzugStorage } from "umzug";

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

/// Why a migration run failed.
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

  /// Reads every `*.sql` file of `dir`. Other files are ignored, as sqlx does; a file that is not UTF-8 fails.
  static async fromDir(dir: string): Promise<Migrator> {
    const files: Record<string, string> = {};
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      if (name.endsWith(".sql") && (await stat(path)).isFile()) {
        files[name] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
      }
    }
    return Migrator.fromFiles(files);
  }
}

/// Applies every pending migration of `migrators` as one set, ordered by version.
/// One table, `omz._sqlx_migrations`, tracks them all.
/// Applied versions that no migrator lists, such as those of a removed module, do not fail the run.
/// `owners` names the module of each migrator, so an error says whose migration it is.
export async function runMigrations(sql: Sql, migrators: Migrator[], owners?: ReadonlyMap<Migrator, string>): Promise<void> {
  const migrations = new Migrator(migrators.flatMap((migrator) => migrator.migrations)).migrations;
  const ownerOf = new Map<number, string>();
  for (const migrator of migrators) {
    const owner = owners?.get(migrator);
    if (owner !== undefined) for (const migration of migrator.migrations) ownerOf.set(migration.version, owner);
  }
  let umzugError: (new (...args: never[]) => Error & { migration: { name: string } }) | undefined;
  try {
    // The advisory lock belongs to a session, so every statement runs on one reserved connection.
    const conn = await sql.reserve();
    try {
      await withLock(conn, async () => {
        await conn.unsafe(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA};`);
        await conn.unsafe(CREATE_TABLE);
        const storage = new SqlxStorage(conn, migrations, ownerOf);
        // The dirty and changed-file checks run here. With nothing pending, as at most starts, the run ends.
        const applied = new Set(await storage.executed());
        if (migrations.every((migration) => applied.has(String(migration.version)))) return;
        // umzug loads only when a migration runs. It brings a command-line parser and adds tens of ms to a start.
        const { MigrationError, Umzug } = await import("umzug");
        umzugError = MigrationError;
        const umzug = new Umzug({
          // umzug names a migration by its version, the one key sqlx tracks.
          migrations: migrations.map((migration) => ({
            name: String(migration.version),
            up: () => storage.execute(migration),
          })),
          storage,
          logger: undefined,
        });
        await umzug.up();
      });
    } finally {
      conn.release();
    }
  } catch (error) {
    if (error instanceof MigrateError) throw error;
    if (umzugError !== undefined && error instanceof umzugError) {
      throw new MigrateError("execute", error.message, { version: Number(error.migration.name), cause: error.cause });
    }
    throw new MigrateError("execute", error instanceof Error ? error.message : String(error), { cause: error });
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

/// umzug's storage on sqlx's tracking table, with the rows sqlx writes.
class SqlxStorage implements UmzugStorage {
  readonly #conn: ReservedSql;
  readonly #migrations: Migration[];
  /// The migration [`SqlxStorage.execute`] started, and when.
  #running: { migration: Migration; start: bigint } | undefined;
  /// The module of each version, where the caller named it.
  readonly #owners: ReadonlyMap<number, string>;
  /// The applied versions, read once per run.
  #executed: Promise<string[]> | undefined;

  constructor(conn: ReservedSql, migrations: Migration[], owners: ReadonlyMap<number, string> = new Map()) {
    this.#conn = conn;
    this.#migrations = migrations;
    this.#owners = owners;
  }

  /// Where version `version` comes from, after sqlx's own message: its module and file, when known.
  #whose(version: number): string {
    const owner = this.#owners.get(version);
    const migration = this.#migrations.find((one) => one.version === version);
    if (owner === undefined || migration === undefined) return "";
    return ` (module ${owner}, file ${migration.version}_${migration.description.replaceAll(" ", "_")}.sql)`;
  }

  /// Returns applied versions and refuses failed rows where `success = false` or changed migration files.
  /// Both checks run before migrations here.
  /// sqlx checks applied files in version order, so lower pending versions may run before a later file is refused.
  async executed(): Promise<string[]> {
    // The runner reads them first to see whether anything is pending, then umzug asks: sqlx reads them once.
    this.#executed ??= this.#readExecuted();
    return this.#executed;
  }

  async #readExecuted(): Promise<string[]> {
    const [dirty] = await this.#conn.unsafe(DIRTY_VERSION);
    if (dirty !== undefined) {
      const version = Number(dirty["version"]);
      throw new MigrateError(
        "dirty",
        `migration ${version} is partially applied; fix and remove row from \`_sqlx_migrations\` table${this.#whose(version)}`,
        { version },
      );
    }
    const applied = new Map<string, Uint8Array>();
    for (const row of await this.#conn.unsafe(APPLIED)) {
      applied.set(String(row["version"]), row["checksum"] as Uint8Array);
    }
    for (const migration of this.#migrations) {
      const checksum = applied.get(String(migration.version));
      if (checksum !== undefined && !Buffer.from(migration.checksum).equals(checksum)) {
        throw new MigrateError(
          "version_mismatch",
          `migration ${migration.version} was previously applied but has been modified${this.#whose(migration.version)}`,
          { version: migration.version },
        );
      }
    }
    return [...applied.keys()];
  }

  /// Runs one migration through umzug's `up`.
  /// Opens a transaction that also holds the migration row unless the file starts with `-- no-transaction`.
  /// The file runs without parameters through the simple query protocol, which allows multiple statements.
  async execute(migration: Migration): Promise<void> {
    this.#running = { migration, start: process.hrtime.bigint() };
    if (!migration.noTx) await this.#conn.unsafe("BEGIN");
    try {
      await this.#conn.unsafe(migration.sql);
    } catch (error) {
      await this.#rollback(migration);
      throw error;
    }
  }

  /// Records the migration run by [`SqlxStorage.execute`].
  /// The row starts with `execution_time = -1` and commits with the migration, preventing reruns.
  /// After commit, the runner writes the duration in nanoseconds.
  async logMigration(): Promise<void> {
    if (this.#running === undefined) throw new Error("logMigration without a migration running");
    const { migration, start } = this.#running;
    this.#running = undefined;
    const version = int8(this.#conn, BigInt(migration.version));
    try {
      await this.#conn.unsafe(INSERT, [version, migration.description, migration.checksum]);
      if (!migration.noTx) await this.#conn.unsafe("COMMIT");
    } catch (error) {
      await this.#rollback(migration);
      throw error;
    }
    const elapsed = int8(this.#conn, process.hrtime.bigint() - start);
    await this.#conn.unsafe(UPDATE_EXECUTION_TIME, [elapsed, version]);
  }

  /// umzug's `down`, which a run never calls: the server has no down migrations.
  unlogMigration({ name }: MigrationParams<unknown>): Promise<void> {
    return Promise.reject(new Error(`migration ${name} cannot be reverted`));
  }

  async #rollback(migration: Migration): Promise<void> {
    if (!migration.noTx) await this.#conn.unsafe("ROLLBACK").catch(() => {});
  }
}

/// Runs `body` holding sqlx-postgres's advisory lock of the database. sqlx leaves the lock held when a run fails;
/// releasing it then too lets the next run start.
async function withLock(conn: ReservedSql, body: () => Promise<void>): Promise<void> {
  const [row] = await conn.unsafe("SELECT current_database()");
  const id = int8(conn, lockId(String(row?.["current_database"])));
  await conn.unsafe("SELECT pg_advisory_lock($1)", [id]);
  try {
    await body();
  } catch (error) {
    await conn.unsafe("SELECT pg_advisory_unlock($1)", [id]).catch(() => {});
    throw error;
  }
  await conn.unsafe("SELECT pg_advisory_unlock($1)", [id]);
}

/// sqlx-postgres's lock id for a database: CRC-32 (ISO-HDLC) of its name times 0x3d32ad9e.
export function lockId(databaseName: string): bigint {
  return 0x3d32ad9en * BigInt(crc32(Buffer.from(databaseName, "utf8")));
}

/// A bigint bound as `int8` (OID 20), as sqlx binds an `i64`.
function int8(conn: ReservedSql, value: bigint): Parameter<bigint> {
  return conn.typed(value, 20);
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

function resolveError(message: string): MigrateError {
  return new MigrateError("other", `while resolving migrations: ${message}`);
}
