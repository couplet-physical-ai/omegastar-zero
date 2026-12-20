/// The migration gates for `core/migrate.ts`, against sqlx 0.9.1 itself (`oracle.rs`) on `TempDb` databases:
///
/// 1. Resolution: every embedded migration (core's and every module's `spec().migrations`)
///    against `tests/parity/golden/migrations.json` and against what sqlx resolves from the Rust crates' directories:
///    version, description, SHA-384 and no-transaction flag.
/// 2. Upgrade: a database sqlx migrated (all but a few migrations) upgraded by `runMigrations`. Nothing ran again,
///    sqlx's rows are byte-identical, the rest applied with sqlx's rows, and the schema equals a database sqlx
///    migrated whole. Then the reverse: sqlx reads a database `runMigrations` made, whole or partial: no checksum
///    error, nothing pending (or exactly the missing ones), and the rows untouched.
/// 3. `tests/parity/check.ts --migrations-db` on the databases `runMigrations` migrated.
///
/// Run from `server/` with `OMZ_TEST_DATABASE_URL` exported, after building the oracle (see `oracle.rs`):
///   bun src/core/testdata/migrate/gate.ts <path to omz-migrate-oracle>
/// Exits 1 when a check fails. No connection string is printed.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

import { all } from "../../../server/modules.ts";
import { type Migration, Migrator, runMigrations } from "../../migrate.ts";
import { MIGRATOR } from "../../migrations/index.ts";
import { TempDb } from "../../testing.ts";

const ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");
const ORACLE = process.argv[2] ?? "";
/// Left out of the sqlx-made database, so that `runMigrations` has work to do. These are the newest migration
/// of every module with more than one, and the whole of a module added later.
const SKIP = [2001, 3001, 4001, 8023, 17000];

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === "" ? "" : `: ${detail}`}`);
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

function migrators(skip: number[] = []): Migrator[] {
  const list = [MIGRATOR, ...all().flatMap((spec) => (spec.migrations === null ? [] : [spec.migrations]))];
  return list.map((migrator) => new Migrator(migrator.migrations.filter((m) => !skip.includes(m.version))));
}

function key(m: { version: number; description: string; sha384: string; noTx: boolean }): string {
  return `${m.version}\t${m.description}\t${m.sha384}\t${m.noTx}`;
}

const CRATE_DIRS = readdirSync(join(ROOT, "crates"))
  .map((crate) => join(ROOT, "crates", crate, "migrations"))
  .filter((dir) => existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".sql")));

/// Runs the oracle on the database at `url` (passed in its environment, never on the command line).
function oracle(args: string[], url?: string): string {
  const result = spawnSync(ORACLE, args, {
    env: { ...process.env, ...(url === undefined ? {} : { ORACLE_DATABASE_URL: url }) },
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.status !== 0) throw new Error(`oracle ${args[0]} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

const SNAPSHOT = `SELECT version::text AS version, description, (installed_on AT TIME ZONE 'UTC')::text AS installed_on,
  success, encode(checksum, 'hex') AS checksum, execution_time::text AS execution_time
  FROM omz._sqlx_migrations m ORDER BY m.version`;

/// The definition of every relation, column, index, constraint, function and trigger in `omz`, and the row count
/// of every table but the tracking table.
const CATALOG = `
SELECT 'col ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
       || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END || COALESCE(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS line
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE c.relnamespace = 'omz'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'rel ' || relname || ' ' || relkind::text FROM pg_class WHERE relnamespace = 'omz'::regnamespace
UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes WHERE schemaname = 'omz'
UNION ALL SELECT 'con ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace = 'omz'::regnamespace
UNION ALL SELECT 'fn ' || oid::regprocedure::text || ' ' || md5(prosrc) FROM pg_proc WHERE pronamespace = 'omz'::regnamespace
UNION ALL SELECT 'trg ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  WHERE c.relnamespace = 'omz'::regnamespace AND NOT t.tgisinternal
UNION ALL SELECT 'rows ' || table_name || ' ' ||
  (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM omz.%I', table_name), false, true, '')))[1]::text
  FROM information_schema.tables WHERE table_schema = 'omz' AND table_type = 'BASE TABLE' AND table_name <> '_sqlx_migrations'
ORDER BY 1`;

async function read(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 });
  try {
    return [...(await sql.unsafe(text))];
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const snapshot = (url: string) => read(url, SNAPSHOT);
async function catalog(url: string): Promise<string[]> {
  return (await read(url, CATALOG)).map((row) => String(row["line"]));
}

/// `runMigrations` through the server's own pool (`Db`).
async function migrate(temp: TempDb, skip: number[] = []): Promise<void> {
  const db = await temp.connect();
  try {
    await runMigrations(db.sql, migrators(skip));
  } finally {
    await db.close();
  }
}

/// `runMigrations` through a pool that records every statement, so the migration files it ran can be counted.
async function migrateLogged(temp: TempDb): Promise<string[]> {
  const texts: string[] = [];
  const sql = postgres(temp.url, {
    max: 4,
    connection: { search_path: "omz" },
    onnotice: () => {},
    debug: (_conn: number, text: string) => {
      texts.push(text);
    },
  });
  try {
    await runMigrations(sql, migrators());
  } finally {
    await sql.end({ timeout: 5 });
  }
  return texts;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const matched = (a: string[], b: string[]): number => a.filter((line) => b.includes(line)).length;
const versions = (rows: Record<string, unknown>[]): number[] => rows.map((row) => Number(row["version"]));
/// A row without the two values that depend on when and how fast it ran.
const shape = (row: Record<string, unknown>) => [row["version"], row["description"], row["success"], row["checksum"]];
const timed = (row: Record<string, unknown>): boolean =>
  typeof row["installed_on"] === "string" && BigInt(String(row["execution_time"])) > 0n;

/// Runs `tests/parity/check.ts --migrations-db` with the password in `PGPASSWORD`, not on the command line,
/// and prints its report with the connection string cut out.
function parity(url: string, label: string): void {
  const target = new URL(url);
  const password = decodeURIComponent(target.password);
  target.password = "";
  const result = spawnSync(
    process.execPath,
    [join(ROOT, "tests", "parity", "check.ts"), "--migrations-db", target.toString()],
    {
      cwd: ROOT,
      env: { ...process.env, ...(password === "" ? {} : { PGPASSWORD: password }) },
      encoding: "utf8",
      timeout: 300_000,
    },
  );
  const report = (result.stdout ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.replace(/ at \S+ vs /, " at <database> vs "));
  for (const line of report) console.log(`  ${line}`);
  check(`gate 3 parity --migrations-db (${label})`, result.status === 0, `exit ${result.status}`);
}

function gate1(): void {
  const golden = (
    JSON.parse(readFileSync(join(ROOT, "tests", "parity", "golden", "migrations.json"), "utf8")) as {
      migrations: { version: number; description: string; sha384: string; no_tx: boolean }[];
    }
  ).migrations.map((m) => key({ version: m.version, description: m.description, sha384: m.sha384, noTx: m.no_tx }));
  const ours = migrators()
    .flatMap((migrator) => migrator.migrations)
    .toSorted((a: Migration, b: Migration) => a.version - b.version)
    .map((m) => key({ version: m.version, description: m.description, sha384: hex(m.checksum), noTx: m.noTx }));
  const sqlx = oracle(["list", ...CRATE_DIRS])
    .split("\n")
    .filter((line) => line !== "");
  check(
    "gate 1 embedded migrations vs golden",
    same(ours, golden),
    `${golden.length} golden / ${ours.length} ours / ${matched(golden, ours)} identical`,
  );
  check(
    "gate 1 embedded migrations vs sqlx resolving the crates",
    same(ours, sqlx),
    `${sqlx.length} sqlx / ${ours.length} ours / ${matched(sqlx, ours)} identical`,
  );
}

async function gate2and3(): Promise<void> {
  const temps: TempDb[] = [];
  const create = async (): Promise<TempDb> => {
    const temp = await TempDb.create();
    if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
    temps.push(temp);
    return temp;
  };
  try {
    // B: sqlx migrates everything, the reference.
    const b = await create();
    check("sqlx migrates a fresh database", oracle(["apply", "-", ...CRATE_DIRS], b.url).trim() === "run=ok");
    const bRows = await snapshot(b.url);
    const bCatalog = await catalog(b.url);

    // A: sqlx migrates all but SKIP (a v0.2.5-made database), then runMigrations upgrades it.
    const a = await create();
    check("sqlx migrates all but the skipped", oracle(["apply", SKIP.join(","), ...CRATE_DIRS], a.url).trim() === "run=ok");
    const aBefore = await snapshot(a.url);
    const texts = await migrateLogged(a);
    const aAfter = await snapshot(a.url);
    const files = migrators().flatMap((migrator) => migrator.migrations);
    const ran = files
      .filter((m) => texts.includes(m.sql))
      .map((m) => m.version)
      .toSorted((x, y) => x - y);
    check("gate 2 upgrade ran only the missing migrations", same(ran, SKIP), `ran ${ran.join(",")}`);
    const kept = aAfter.filter((row) => !SKIP.includes(Number(row["version"])));
    check(
      "gate 2 upgrade left sqlx's rows byte-identical",
      same(kept, aBefore),
      `${aBefore.length} sqlx rows, ${kept.filter((row, i) => same(row, aBefore[i])).length} identical`,
    );
    const added = aAfter.filter((row) => SKIP.includes(Number(row["version"])));
    check(
      "gate 2 upgrade added sqlx's rows for the rest",
      same(versions(added), SKIP) && added.every(timed) &&
        same(added.map(shape), bRows.filter((row) => SKIP.includes(Number(row["version"]))).map(shape)),
      `${added.length} added`,
    );
    check("gate 2 upgraded table equals sqlx's (version, description, success, checksum)", same(aAfter.map(shape), bRows.map(shape)), `${aAfter.length} rows`);
    const aCatalog = await catalog(a.url);
    check("gate 2 upgraded schema equals sqlx's", same(aCatalog, bCatalog), `${aCatalog.length} catalog lines`);
    const aCheck = oracle(["check", ...CRATE_DIRS], a.url).trim();
    check("gate 2 sqlx reads the upgraded database", aCheck === `applied=${bRows.length} pending=[] changed=[]\nrun=ok`, aCheck.replace("\n", " "));
    check("gate 2 sqlx wrote nothing to the upgraded database", same(await snapshot(a.url), aAfter));

    // C: runMigrations migrates everything; sqlx then reads it.
    const c = await create();
    await migrate(c);
    const cRows = await snapshot(c.url);
    check(
      "gate 2 runMigrations writes sqlx's rows",
      same(cRows.map(shape), bRows.map(shape)) && cRows.every(timed),
      `${cRows.length} rows vs sqlx's ${bRows.length}`,
    );
    const [cTable, bTable] = await Promise.all(
      [c, b].map((temp) =>
        read(
          temp.url,
          `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
           WHERE table_schema = 'omz' AND table_name = '_sqlx_migrations' ORDER BY ordinal_position`,
        ),
      ),
    );
    check("gate 2 tracking table definition equals sqlx's", same(cTable, bTable), `${cTable?.length} columns`);
    const cCatalog = await catalog(c.url);
    check("gate 2 schema equals sqlx's", same(cCatalog, bCatalog), `${cCatalog.length} catalog lines`);
    const cCheck = oracle(["check", ...CRATE_DIRS], c.url).trim();
    check("gate 2 sqlx reads the runMigrations database", cCheck === `applied=${bRows.length} pending=[] changed=[]\nrun=ok`, cCheck.replace("\n", " "));
    check("gate 2 sqlx wrote nothing to it", same(await snapshot(c.url), cRows));

    // D: runMigrations migrates all but SKIP; sqlx then applies the rest.
    const d = await create();
    await migrate(d, SKIP);
    const dBefore = await snapshot(d.url);
    const dCheck = oracle(["check", ...CRATE_DIRS], d.url).trim();
    check(
      "gate 2 sqlx sees exactly the missing migrations pending",
      dCheck === `applied=${dBefore.length} pending=[${SKIP.join(", ")}] changed=[]\nrun=ok`,
      dCheck.replace("\n", " "),
    );
    const dAfter = await snapshot(d.url);
    check(
      "gate 2 sqlx left runMigrations's rows byte-identical",
      same(dAfter.filter((row) => !SKIP.includes(Number(row["version"]))), dBefore),
    );
    check("gate 2 sqlx-finished table equals sqlx's", same(dAfter.map(shape), bRows.map(shape)) && dAfter.every(timed));

    parity(c.url, "runMigrations from empty");
    parity(a.url, "sqlx database upgraded by runMigrations");
  } finally {
    for (const temp of temps) await temp.drop();
  }
}

if (!existsSync(ORACLE)) {
  console.error("usage: bun src/core/testdata/migrate/gate.ts <path to omz-migrate-oracle>");
  process.exit(2);
}
gate1();
await gate2and3();
console.log(failures === 0 ? "all gates pass" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
