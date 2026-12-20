// Checks migration files against golden/migrations.json.
// Compares names, versions, descriptions, and SHA-384 hashes.
// Also checks rows applied in omz._sqlx_migrations.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import pgpass from "pgpass";
import postgres from "postgres";

import { asArray, asObject, isObject, type Json } from "./json.ts";
import { newSection, type Section } from "./report.ts";

export interface GoldenMigration {
  crate: string;
  version: number;
  description: string;
  file: string;
  bytes: number;
  sha384: string;
  no_tx?: boolean;
  migration_type?: string;
}

export interface FoundMigration {
  crate?: string;
  version: number;
  description: string;
  file: string;
  path: string;
  bytes: number;
  sha384: string;
  no_tx: boolean;
  migration_type: string;
}

/** golden/migrations.json is {sqlx, migrations: [...]}; a bare array is accepted too. */
export function goldenMigrations(doc: Json): GoldenMigration[] {
  const list = Array.isArray(doc) ? doc : asArray(asObject(doc).migrations);
  return list.filter(isObject).map((m) => ({
    crate: String(m.crate ?? ""),
    version: Number(m.version),
    description: String(m.description ?? ""),
    file: String(m.file ?? ""),
    bytes: Number(m.bytes ?? -1),
    sha384: String(m.sha384 ?? "").toLowerCase(),
    ...(typeof m.no_tx === "boolean" ? { no_tx: m.no_tx } : {}),
    ...(typeof m.migration_type === "string" ? { migration_type: m.migration_type } : {}),
  }));
}

const SKIP_DIRS = new Set(["node_modules", "target", ".git", "dist", "fixtures"]);

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".sql")) {
      out.push(full);
    }
  }
}

/**
 * This matches sqlx 0.9 `resolve`.
 * The file name splits at its first `_`; the prefix is the integer version.
 * `.up.sql` and `.down.sql` select `ReversibleUp` and `ReversibleDown`. Other files use `Simple`.
 * The description is the rest without that suffix. Each `_` becomes a space.
 * `no_tx` is true when the text starts with `-- no-transaction`.
 */
export function parseMigrationName(file: string): { version: number; description: string; migration_type: string } | undefined {
  const cut = file.indexOf("_");
  if (cut < 0) return undefined;
  const head = file.slice(0, cut);
  const rest = file.slice(cut + 1);
  if (!rest.endsWith(".sql") || !/^[0-9]+$/.test(head)) return undefined;
  const type = rest.endsWith(".up.sql") ? "ReversibleUp" : rest.endsWith(".down.sql") ? "ReversibleDown" : "Simple";
  const suffix = type === "ReversibleUp" ? ".up.sql" : type === "ReversibleDown" ? ".down.sql" : ".sql";
  return { version: Number(head), description: rest.slice(0, rest.length - suffix.length).replaceAll("_", " "), migration_type: type };
}

/** The crate a migration file belongs to, from its location (Rust crates or the TS server layout). */
export function crateOf(path: string): string | undefined {
  const parts = path.split(sep);
  const at = parts.lastIndexOf("migrations");
  if (at < 1) return undefined;
  const owner = parts[at - 1] ?? "";
  if (owner.startsWith("omz-")) return owner;
  if (owner === "core") return "omz-core";
  if (parts[at - 2] === "modules" || parts[at - 2] === "lib") return `omz-${owner}`;
  return undefined;
}

export function scanMigrations(dir: string): { found: FoundMigration[]; unparsed: string[] } {
  const files: string[] = [];
  walk(dir, files);
  const found: FoundMigration[] = [];
  const unparsed: string[] = [];
  for (const path of files) {
    const file = basename(path);
    const parsed = parseMigrationName(file);
    if (!parsed) {
      unparsed.push(relative(dir, path));
      continue;
    }
    const bytes = readFileSync(path);
    const crate = crateOf(path);
    found.push({
      ...(crate !== undefined ? { crate } : {}),
      ...parsed,
      file,
      path: relative(dir, path) || file,
      bytes: bytes.length,
      sha384: createHash("sha384").update(bytes).digest("hex"),
      no_tx: bytes.subarray(0, 17).toString("utf8") === "-- no-transaction",
    });
  }
  return { found, unparsed };
}

function normalizeHash(value: string): string {
  const text = value.trim();
  if (/^[0-9a-fA-F]{96}$/.test(text)) return text.toLowerCase();
  if (/^\\x[0-9a-fA-F]{96}$/.test(text)) return text.slice(2).toLowerCase();
  try {
    const raw = Buffer.from(text, "base64");
    if (raw.length === 48) return raw.toString("hex");
  } catch {
    // not base64
  }
  return text.toLowerCase();
}

/**
 * Compare one migration file with its pinned entry.
 * A golden migration and an accepted addition get the same checks.
 */
function compareFile(g: GoldenMigration, a: FoundMigration, section: Section): void {
  const group = [`${g.version} ${g.file} (${g.crate})`];
  const field = (name: string, gv: unknown, av: unknown, severity: "error" | "warning" = "error") => {
    if (gv !== av) section.findings.push({ severity, group, field: name, golden: gv, actual: av, ...(name === "file" ? { message: a.path } : {}) });
  };
  field("file", g.file, a.file);
  field("description", g.description, a.description);
  field("sha384", normalizeHash(g.sha384), a.sha384);
  if (g.bytes >= 0) field("bytes", g.bytes, a.bytes);
  if (g.no_tx !== undefined) field("no_tx", g.no_tx, a.no_tx);
  if (g.migration_type !== undefined) field("migration_type", g.migration_type, a.migration_type);
  if (a.crate !== undefined && g.crate !== "") field("crate (from its directory)", g.crate, a.crate, "warning");
}

/**
 * `added` lists the migrations v0.3.0 adds (golden/migrations-added.json).
 * Their files may be absent, because the v0.2.5 code has none. A present file must match its entry.
 */
export function checkMigrations(golden: GoldenMigration[], dir: string, goldenLabel: string, added: GoldenMigration[] = []): Section {
  const section = newSection("migrations", `${dir} vs ${goldenLabel}`);
  let found: FoundMigration[];
  let unparsed: string[];
  try {
    if (!statSync(dir).isDirectory()) throw new Error("not a directory");
    ({ found, unparsed } = scanMigrations(dir));
  } catch (error) {
    section.failure = `cannot read ${dir}: ${(error as Error).message}`;
    return section;
  }
  for (const path of unparsed) {
    section.findings.push({
      severity: "error",
      group: [path],
      field: "file name",
      message: "a .sql file whose name is not <VERSION>_<DESCRIPTION>.sql (sqlx refuses to resolve it)",
    });
  }
  const byVersion = new Map<number, FoundMigration[]>();
  for (const m of found) byVersion.set(m.version, [...(byVersion.get(m.version) ?? []), m]);
  for (const [version, list] of byVersion) {
    if (list.length > 1) {
      section.findings.push({
        severity: "error",
        group: [`version ${version}`],
        field: "version",
        message: `found ${list.length} files with this version: ${list.map((m) => m.path).join(", ")}`,
      });
    }
  }
  const goldenVersions = new Set(golden.map((g) => g.version));
  const addedByVersion = new Map(added.map((g) => [g.version, g]));
  let matched = 0;
  for (const g of golden) {
    const a = byVersion.get(g.version)?.[0];
    if (!a) {
      section.findings.push({ severity: "error", group: [`${g.version} ${g.file} (${g.crate})`], field: "file", message: "only in golden" });
      continue;
    }
    matched++;
    compareFile(g, a, section);
  }
  let addedFound = 0;
  for (const a of found) {
    if (goldenVersions.has(a.version)) continue;
    const g = addedByVersion.get(a.version);
    if (g !== undefined) {
      addedFound++;
      compareFile(g, a, section);
      continue;
    }
    section.findings.push({ severity: "error", group: [`${a.version} ${a.file}`], field: "file", message: `only in actual (${a.path})` });
  }
  section.stats = {
    migrations: `${golden.length} golden / ${found.length} found / ${matched} matched / ${addedFound} of ${added.length} accepted additions`,
  };
  return section;
}

// The applied rows, read with postgres.js. The password comes from the URL, else PGPASSWORD, else
// PGPASSFILE or ~/.pgpass (looked up with pgpass, as psql would). It never prompts and never creates
// a database.

export interface AppliedRow {
  version: number;
  description: string;
  success: boolean;
  checksum: string;
  executionTime: number;
}

/** One row as postgres.js returns it: int8 as a string, bytea as a Buffer. */
export interface RawRow {
  version: string | number;
  description: string;
  success: boolean;
  checksum: Uint8Array | null;
  execution_time: string | number;
}

/** Masks the password of a connection URL for display. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password !== "") u.password = "***";
    return u.toString();
  } catch {
    return "(connection string)";
  }
}

export function appliedRow(raw: RawRow): AppliedRow {
  return {
    version: Number(raw.version),
    description: raw.description,
    success: raw.success,
    checksum: raw.checksum === null ? "" : Buffer.from(raw.checksum).toString("hex"),
    executionTime: Number(raw.execution_time),
  };
}

/**
 * Returns the matching PGPASSFILE or ~/.pgpass entry, or undefined.
 * Like libpq, it matches a Unix socket directory against host "localhost".
 */
export function pgpassPassword(conn: { host: string; port: number; database: string; user: string }): Promise<string | undefined> {
  const host = conn.host.startsWith("/") ? "localhost" : conn.host;
  return new Promise((resolve) => pgpass({ ...conn, host }, resolve));
}

/** Every row of omz._sqlx_migrations, ordered by version, over one bounded connection. */
export async function readAppliedRows(url: string, timeoutSeconds: number): Promise<AppliedRow[]> {
  // postgres.js reads the URL's password and PGPASSWORD itself; only the password file is glue.
  const fromFile = new URL(url).password === "" && !Object.hasOwn(process.env, "PGPASSWORD");
  const sql: postgres.Sql = postgres(url, {
    ...(fromFile
      ? {
          pass: async (): Promise<string> => {
            const o = sql.options;
            return (await pgpassPassword({ host: o.host[0] ?? "localhost", port: o.port[0] ?? 5432, database: o.database, user: o.user })) ?? "";
          },
        }
      : {}),
    max: 1,
    connect_timeout: 10,
    idle_timeout: 1,
    onnotice: () => {},
    connection: { application_name: "omz-parity", statement_timeout: timeoutSeconds * 1000 },
  });
  try {
    const rows = await sql<RawRow[]>`SELECT version, description, success, checksum, execution_time FROM omz._sqlx_migrations ORDER BY version`;
    return rows.map(appliedRow);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export function compareRows(golden: GoldenMigration[], rows: AppliedRow[], section: Section, added: GoldenMigration[] = []): void {
  const byVersion = new Map(rows.map((r) => [r.version, r]));
  const known = new Set(golden.map((g) => g.version));
  const addedByVersion = new Map(added.map((g) => [g.version, g]));
  for (const g of golden) {
    const group = [`${g.version} ${g.file}`];
    const row = byVersion.get(g.version);
    if (!row) {
      section.findings.push({ severity: "error", group, field: "row", message: "not applied (no row in omz._sqlx_migrations)" });
      continue;
    }
    if (row.description !== g.description) section.findings.push({ severity: "error", group, field: "description", golden: g.description, actual: row.description });
    if (row.checksum !== normalizeHash(g.sha384)) section.findings.push({ severity: "error", group, field: "checksum", golden: normalizeHash(g.sha384), actual: row.checksum });
    if (!row.success) section.findings.push({ severity: "error", group, field: "success", golden: true, actual: row.success });
    if (!Number.isFinite(row.executionTime) || row.executionTime < 0) {
      section.findings.push({ severity: "error", group, field: "execution_time", message: "must be ≥ 0 (nanoseconds) after the run", actual: row.executionTime });
    }
  }
  for (const row of rows) {
    const g = addedByVersion.get(row.version);
    if (!known.has(row.version) && g !== undefined) {
      const group = [`${g.version} ${g.file} (accepted addition)`];
      if (row.description !== g.description) section.findings.push({ severity: "error", group, field: "description", golden: g.description, actual: row.description });
      if (row.checksum !== normalizeHash(g.sha384)) section.findings.push({ severity: "error", group, field: "checksum", golden: normalizeHash(g.sha384), actual: row.checksum });
      if (!row.success) section.findings.push({ severity: "error", group, field: "success", golden: true, actual: row.success });
      continue;
    }
    if (!known.has(row.version)) {
      section.findings.push({ severity: "warning", group: [`${row.version} ${row.description}`], field: "row", message: "applied but not a golden migration (sqlx ignores it: ignore_missing)" });
    }
  }
  section.stats = { rows: `${rows.length} applied / ${golden.length} golden` };
}

/** The applied rows against the golden; a connection or query error means the check could not run. */
export async function checkMigrationRows(
  golden: GoldenMigration[],
  url: string,
  goldenLabel: string,
  timeoutSeconds: number,
  added: GoldenMigration[] = [],
): Promise<Section> {
  const section = newSection("migrations-db", `omz._sqlx_migrations at ${redactUrl(url)} vs ${goldenLabel}`);
  let rows: AppliedRow[];
  try {
    rows = await readAppliedRows(url, timeoutSeconds);
  } catch (error) {
    section.failure = `cannot read omz._sqlx_migrations: ${(error as Error).message}`;
    return section;
  }
  compareRows(golden, rows, section, added);
  return section;
}
