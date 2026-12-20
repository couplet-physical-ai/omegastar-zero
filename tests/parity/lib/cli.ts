// Replays golden/cli/index.json against an `omzero` binary.
// Each case uses a fresh scratch directory and an exact environment.
// Compare exit code, stdout, and stderr after normalization.
// BEHAVIOUR differences fail: exit code, successful stdout, version, help surface, and HTTP error status and code.
// WORDING differences appear in release notes and fail only with strictWording.
// They include error messages, hints, and help layout (lib/clisurface.ts).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  caseCommand,
  caseKind,
  compareHelpSurface,
  errorBodies,
  helpAdditions,
  builtinHelpCase,
  NO_CLI_ADDITIONS,
  statusLines,
  withoutNamedLines,
  type AddedProperties,
  type AddedRow,
  type CaseKind,
  type CliAdded,
  type RowValue,
} from "./clisurface.ts";
import { fillFixtures, fixtureNames, fixturePairs, fixtureProblem, FIXTURES_FILE, type FixtureResult } from "./fixtures.ts";
import { asArray, asObject, isObject, type Json } from "./json.ts";
import { unifiedDiff } from "./linediff.ts";
import { commandAndEnv } from "./mcp.ts";
import { fingerprintForms, normalizeText, type NormalizeContext } from "./normalize.ts";
import { insertProperties, prettyJson } from "./properties.ts";
import { newSection, type Finding, type Section } from "./report.ts";
import stableStringify from "json-stable-stringify";
import { parse as parseLossless, stringify as stringifyLossless } from "lossless-json";
import { parse as parseToml } from "smol-toml";

export interface CliCase {
  id: string;
  args: string[];
  /** Variables on top of the base environment; values may hold placeholders. null unsets one. */
  env: Record<string, string | null>;
  needs: "none" | "server";
  exit: number;
  stdout: string;
  stderr: string;
  /** Files to create before the run, path → content (placeholders apply to both). */
  files?: Record<string, string>;
  /**
   * The output sorts records by a key hidden by normalization.
   * The identity provider generates random ids, so record order varies across servers.
   * Compare table rows after the header, or sort JSON `items` before comparing stdout.
   * Keep every other output detail exact.
   */
  unordered?: boolean;
  /** "no-installation": the case expects no Omegastar Zero server installed on the machine running it. */
  requires?: string;
}

/** The live server the needs:"server" cases talk to. */
export interface ServerAccess {
  url?: string;
  fingerprint?: string;
  apiKey?: string;
  /** server.toml of a server on this machine (for the cases with OMZ_CONFIG=<server_config>). */
  serverConfig?: string;
  /** Its data_dir and database name, from server.toml. */
  serverData?: string;
  database?: string;
}

export interface CliOptions {
  /** A path to omzero, or a command line ("bun server/src/main.ts", leading NAME=value words allowed). */
  command: string;
  goldenDir: string;
  server: ServerAccess;
  timeoutSeconds: number;
  /** Versions normalized to <version>: 0.2.5 and the tested binary's own. */
  versions: string[];
  /** Only cases whose id matches. */
  filter?: RegExp;
  keepScratch: boolean;
  /** WORDING differences fail too: today's byte-for-byte comparison (--strict-wording). */
  strictWording?: boolean;
  /** golden/added-0.3.0.json, key `cli`: options, commands and rows added since v0.2.5, reported as notes instead of differences. */
  added?: CliAdded;
  /**
   * What golden/cli/fixtures.json made on the live server, for the cases that name a fixture. Without it (no server)
   * those cases are skipped.
   */
  fixtures?: FixtureResult;
}

/** golden/cli/index.json: an array of cases (or {cases: [...]}); stdout/stderr name files next to it. */
export function loadCases(dir: string): CliCase[] {
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as Json;
  const list = Array.isArray(index) ? index : asArray(asObject(index).cases);
  return list.filter(isObject).map((c, i) => {
    const id = typeof c.id === "string" ? c.id : `case-${i}`;
    const text = (key: "stdout" | "stderr", ext: string): string => {
      const v = c[key];
      if (typeof v === "string") {
        if (/\.(out|err|txt)$/.test(v) && !v.includes("\n") && existsSync(join(dir, v))) return readFileSync(join(dir, v), "utf8");
        return v;
      }
      const fallback = join(dir, `${id}.${ext}`);
      return existsSync(fallback) ? readFileSync(fallback, "utf8") : "";
    };
    const env: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(asObject(c.env))) env[k] = v === null ? null : String(v);
    const files: Record<string, string> = {};
    for (const [k, v] of Object.entries(asObject(c.files))) files[k] = String(v);
    return {
      id,
      args: asArray(c.args).map(String),
      env,
      needs: c.needs === "server" ? "server" : "none",
      exit: typeof c.exit === "number" ? c.exit : Number(c.exit ?? 0),
      stdout: text("stdout", "out"),
      stderr: text("stderr", "err"),
      ...(Object.keys(files).length > 0 ? { files } : {}),
      ...(c.unordered === true ? { unordered: true } : {}),
      ...(typeof c.requires === "string" ? { requires: c.requires } : {}),
    };
  });
}

/** A TOML file as a plain object (smol-toml, core's TOML library); a parse error names the file. */
function readToml(file: string): Record<string, unknown> {
  try {
    return asObject(parseToml(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(`${file} is not valid TOML: ${(error as Error).message}`, { cause: error });
  }
}

const tomlString = (table: unknown, key: string): string | undefined => {
  const value = asObject(table)[key];
  return typeof value === "string" ? value : undefined;
};

/** URL, fingerprint and API key of the current (or the named) profile of an XDG_CONFIG_HOME. */
export function profileAccess(configHome: string, name?: string): ServerAccess {
  const file = join(configHome, "omegastar-zero", "profiles.toml");
  const toml = readToml(file);
  const current = name ?? tomlString(toml, "current") ?? "default";
  const profiles = asObject(toml.profiles);
  const p = profiles[current];
  if (!Object.hasOwn(profiles, current) || !isObject(p)) throw new Error(`${file} has no profile "${current}"`);
  const pick = (k: string) => {
    const v = tomlString(p, k);
    return v !== undefined && v !== "" ? v : undefined;
  };
  const url = pick("url");
  const fingerprint = pick("fingerprint");
  const apiKey = pick("api_key") ?? pick("session");
  return { ...(url ? { url } : {}), ...(fingerprint ? { fingerprint } : {}), ...(apiKey ? { apiKey } : {}) };
}

/** data_dir and the database name (the path of database_url) of a server.toml. */
export function serverConfigFacts(path: string): Pick<ServerAccess, "serverData" | "database"> {
  const top = readToml(path);
  const dataDir = tomlString(top, "data_dir");
  let database: string | undefined;
  const dsn = tomlString(top, "database_url");
  if (dsn !== undefined) {
    try {
      const name = decodeURIComponent(new URL(dsn).pathname.replace(/^\//, ""));
      if (name !== "") database = name;
    } catch {
      // not a URL
    }
  }
  return { ...(dataDir ? { serverData: dataDir } : {}), ...(database ? { database } : {}) };
}

/**
 * The command as argv plus the NAME=value assignments that lead it ("FOO=1 bun main.ts"). A relative path
 * among its words (`server/src/main.ts`) that exists here is made absolute: every case runs in its own cwd.
 */
export function parseCommand(command: string): { argv: string[]; env: Record<string, string> } {
  if (existsSync(command)) return { argv: [resolve(command)], env: {} };
  const parsed = commandAndEnv(command);
  const [cmd, ...rest] = parsed.argv as [string, ...string[]];
  const words = rest.map((w) => (w.includes("/") && !w.startsWith("/") && existsSync(w) ? resolve(w) : w));
  return { argv: [which(cmd) ?? cmd, ...words], env: parsed.env };
}

export function commandArgv(command: string): string[] {
  return parseCommand(command).argv;
}

/** Absolute path of a command, looked up in this process's PATH (the cases run with PATH=/usr/bin:/bin). */
function which(cmd: string): string | undefined {
  if (cmd.includes("/")) return resolve(cmd);
  return Bun.which(cmd) ?? undefined;
}

/** The version the binary prints for `--version` ("omzero 0.3.0" → "0.3.0"), for normalization. */
export function detectVersion(command: string, timeoutSeconds: number): string | undefined {
  const { argv, env } = parseCommand(command);
  const [cmd, ...pre] = argv as [string, ...string[]];
  const r = spawnSync(cmd, [...pre, "--version"], { encoding: "utf8", env: { ...process.env, ...env }, timeout: timeoutSeconds * 1000, stdio: ["ignore", "pipe", "pipe"] });
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(r.stdout ?? "");
  return m?.[1];
}

interface Scratch {
  root: string;
  home: string;
  config: string;
}

function makeScratch(base: string, id: string): Scratch {
  const root = realpathSync(mkdtempSync(join(base, `${id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48)}-`)));
  const s: Scratch = { root, home: join(root, "home"), config: join(root, "config") };
  mkdirSync(s.home);
  mkdirSync(s.config);
  return s;
}

/**
 * This id replaces `<uuid>` in arguments.
 * The golden normalizes made-up ids in not-found calls.
 * For example, `people get <uuid>` returns 404.
 * Any valid v7 id that names nothing reproduces those calls.
 */
export const ABSENT_UUID = "01900000-0000-7000-8000-000000000000";

/**
 * The fixtures a case uses: each `<fixture:NAME>` in its args, env, files or golden output.
 * Only such cases have fixture values filled in and normalized back.
 * Every other case runs as before.
 */
export function caseFixtures(c: Pick<CliCase, "args" | "env" | "files" | "stdout" | "stderr">): Set<string> {
  return fixtureNames(JSON.stringify([c.args, c.env, c.files ?? {}, c.stdout, c.stderr]));
}

/** The placeholders of golden/cli/README.md and their values for one case. */
function placeholders(s: Scratch, server: ServerAccess, version: string | undefined, forFiles: boolean): [string, string][] {
  const out: [string, string][] = [
    ["<home>", s.home],
    ["<config>", s.config],
    ["<uuid>", ABSENT_UUID],
  ];
  if (forFiles && version !== undefined) out.push(["<version>", version]);
  if (server.url !== undefined) out.push(["<url>", server.url]);
  if (server.fingerprint !== undefined) out.push(["<fingerprint>", server.fingerprint.replaceAll(":", "").toLowerCase()]);
  if (server.apiKey !== undefined) out.push(["<api_key>", server.apiKey]);
  if (server.serverConfig !== undefined) out.push(["<server_config>", server.serverConfig]);
  return out;
}

function fill(text: string, pairs: [string, string][], fixtures?: FixtureResult): string {
  let out = text;
  for (const [ph, value] of pairs) out = out.replaceAll(ph, value);
  return fixtures === undefined ? out : fillFixtures(out, fixtures.values);
}

/** The placeholders a case needs that this run cannot provide. */
function missingPlaceholders(c: CliCase, server: ServerAccess): string[] {
  const text = JSON.stringify([c.args, c.env, c.files ?? {}]);
  const need: [string, unknown][] = [
    ["<url>", server.url],
    ["<fingerprint>", server.fingerprint],
    ["<api_key>", server.apiKey],
    ["<server_config>", server.serverConfig],
  ];
  return need.filter(([ph, value]) => text.includes(ph) && value === undefined).map(([ph]) => ph);
}

/** The exact base environment: env -i HOME=<home> PATH=/usr/bin:/bin XDG_CONFIG_HOME=<config> COLUMNS=100 NO_COLOR=1 TERM=dumb. */
export function baseEnv(home: string, config: string): Record<string, string> {
  return { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: config, COLUMNS: "100", NO_COLOR: "1", TERM: "dumb" };
}

interface Streams {
  stdout: string;
  stderr: string;
}

/**
 * Findings use normalized output, as defined in golden/cli/README.md under "Comparing".
 *
 * Success and version cases treat stdout as BEHAVIOUR and stderr as WORDING.
 * Help cases treat subcommands, options, and positionals as BEHAVIOUR. Help text is WORDING.
 *
 * Error-case stdout is normally empty and is piped by scripts.
 * Without a JSON error body, stdout must match byte for byte.
 * For a JSON error body, codes and field names are BEHAVIOUR. Its messages are WORDING.
 * A non-empty golden stderr must remain non-empty.
 *
 * Status and code in `error: <status> <code>:` lines are BEHAVIOUR.
 * JSON error-body codes and field names are BEHAVIOUR. Stderr messages and hints are WORDING.
 *
 * The caller compares exit codes. WORDING is a warning unless strictWording is set.
 */
/** Server installation files: their presence breaks the `requires: "no-installation"` cases. */
export const INSTALLATION_MARKERS = ["/etc/omegastar-zero/server.toml", "/etc/systemd/system/omegastar-zero.service"];

/** The text with its record order made canonical (see CliCase.unordered). */
export function canonicalOrder(text: string): string {
  try {
    const value = parseLossless(text) as unknown;
    if (typeof value === "object" && value !== null && Array.isArray((value as { items?: unknown }).items)) {
      const v = value as { items: unknown[] };
      const sorted = { ...v, items: v.items.toSorted((a, b) => (stableStringify(a) ?? "").localeCompare(stableStringify(b) ?? "")) };
      return `${stringifyLossless(sorted, undefined, 2) ?? ""}\n`;
    }
  } catch {
    // a table, not JSON
  }
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  const [header, ...rows] = lines;
  return [...(header === undefined ? [] : [header]), ...rows.toSorted(), last].join("\n");
}

function cell(v: RowValue | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}

/** The table row of a named record, in the golden header's columns; an error when a value would widen its column. */
function tableRow(header: string, row: AddedRow): string {
  const cols = [...header.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ key: m[0].toLowerCase(), start: m.index }));
  return cols
    .map((col, i) => {
      if (!Object.hasOwn(row.value, col.key)) throw new Error(`row ${row.id} has no value for the column ${col.key.toUpperCase()}`);
      const text = cell(row.value[col.key]);
      const next = cols[i + 1];
      if (next === undefined) return text;
      const width = next.start - col.start;
      if (text.length > width - 2) throw new Error(`row ${row.id}: ${col.key.toUpperCase()} "${text}" is wider than the v0.2.5 column`);
      return text.padEnd(width);
    })
    .join("");
}

/**
 * The golden stdout with the named rows put in, each right after the record whose id is its `after`. That record
 * is an item of a JSON `items` list (the golden must print back byte for byte from its parse), or a table row
 * by its ID column. Every golden byte stays. Throws when a row cannot be placed (no such record, or more than one).
 */
export function withNamedRows(golden: string, rows: AddedRow[]): string {
  let parsed: unknown;
  try {
    parsed = parseLossless(golden);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    const items = (parsed as { items?: unknown }).items;
    if (typeof parsed !== "object" || parsed === null || !Array.isArray(items)) throw new Error("the golden stdout is JSON without an items list");
    if (`${stringifyLossless(parsed, undefined, 2) ?? ""}\n` !== golden) throw new Error("the golden JSON does not print back byte for byte");
    for (const row of rows) {
      const at = items.flatMap((item, i) => (typeof item === "object" && item !== null && (item as Record<string, unknown>).id === row.after ? [i] : []));
      if (at.length !== 1) throw new Error(`row ${row.id}: ${at.length} items with id "${row.after}" (needs exactly one)`);
      items.splice((at[0] ?? 0) + 1, 0, { ...row.value });
    }
    return `${stringifyLossless(parsed, undefined, 2) ?? ""}\n`;
  }
  const lines = golden.split("\n");
  const header = lines[0] ?? "";
  const cols = [...header.matchAll(/\S+(?: \S+)*/g)];
  const id = cols.findIndex((m) => m[0] === "ID");
  if (id < 0) throw new Error("the golden stdout is neither an items list nor a table with an ID column");
  const idOf = (line: string) => line.slice(cols[id]?.index, cols[id + 1]?.index).trim();
  for (const row of rows) {
    const at = lines.flatMap((line, i) => (i > 0 && idOf(line) === row.after ? [i] : []));
    if (at.length !== 1) throw new Error(`row ${row.id}: ${at.length} table rows with ID "${row.after}" (needs exactly one)`);
    lines.splice((at[0] ?? 0) + 1, 0, tableRow(header, row));
  }
  return lines.join("\n");
}

/**
 * The golden JSON stdout with the named properties put in, each into every object its pointer selects, at its place
 * in key order, then printed as serde_json prints it. The golden must print back byte for byte from its parse, so
 * every v0.2.5 byte stays. Throws when an entry cannot be placed (see lib/properties.ts).
 */
export function withNamedProperties(golden: string, entries: AddedProperties[]): string {
  let doc: unknown;
  try {
    doc = parseLossless(golden);
  } catch {
    throw new Error("the golden stdout is not JSON");
  }
  if (prettyJson(doc) !== golden) throw new Error("the golden JSON does not print back byte for byte");
  for (const e of entries) doc = insertProperties(doc, e.at, e.values);
  return prettyJson(doc);
}

/** "properties a, b in /items/*" for a note. */
function propertiesNote(p: AddedProperties): string {
  return `properties ${Object.keys(p.values).toSorted().join(", ")}${p.at === "" ? "" : ` in ${p.at}`}`;
}

/**
 * `added` is golden/added-0.3.0.json, key `cli`.
 * It applies to help cases by the command in `c.args`, and its rows apply to the success cases they name.
 * Each addition it accepts is pushed to `infos` ("login: added since v0.2.5: --api-key
 * (ref)") instead of being a finding.
 */
export function compareStreams(
  c: Pick<CliCase, "id" | "unordered"> & { args?: string[] },
  kind: CaseKind,
  golden: Streams,
  actual: Streams,
  group: string[],
  strictWording: boolean,
  added: CliAdded = NO_CLI_ADDITIONS,
  infos?: string[],
): Finding[] {
  const out: Finding[] = [];
  const rows = kind === "success" ? added.rows.filter((r) => r.cases.includes(c.id)) : [];
  let goldenLabel = `golden ${c.id}.out`;
  if (rows.length > 0) {
    try {
      golden = { ...golden, stdout: withNamedRows(golden.stdout, rows) };
      goldenLabel += " with the named rows";
    } catch (error) {
      out.push({ severity: "error", group, field: "stdout", message: `named rows cannot be placed: ${(error as Error).message}` });
    }
  }
  const props = kind === "success" ? added.properties.filter((p) => p.cases.includes(c.id)) : [];
  if (props.length > 0) {
    try {
      golden = { ...golden, stdout: withNamedProperties(golden.stdout, props) };
      goldenLabel += " with the named properties";
    } catch (error) {
      out.push({ severity: "error", group, field: "stdout", message: `named properties cannot be placed: ${(error as Error).message}` });
    }
  }
  if (c.unordered === true) {
    golden = { ...golden, stdout: canonicalOrder(golden.stdout) };
    actual = { ...actual, stdout: canonicalOrder(actual.stdout) };
  }
  const wording = strictWording ? "error" : "warning";
  const diff = (stream: "stdout" | "stderr") =>
    unifiedDiff(golden[stream], actual[stream], { golden: stream === "stdout" ? goldenLabel : `golden ${c.id}.err`, actual: `actual ${stream}` });
  const text = (stream: "stdout" | "stderr", message = "differs after normalization") => {
    if (golden[stream] === actual[stream]) return;
    out.push({ severity: wording, class: "wording", group, field: `${stream} (wording)`, message, diff: diff(stream) });
  };
  if (kind === "success" || kind === "version") {
    if (golden.stdout !== actual.stdout) out.push({ severity: "error", group, field: "stdout", message: "differs after normalization", diff: diff("stdout") });
    else if (out.length === 0) {
      for (const r of rows) infos?.push(`${c.id}: added since v0.2.5: row ${r.id} after ${r.after} (${r.ref})`);
      for (const p of props) infos?.push(`${c.id}: added since v0.2.5: ${propertiesNote(p)} (${p.ref})`);
    }
    text("stderr");
    return out;
  }
  if (kind === "help") {
    const command = caseCommand(c.args ?? []);
    const additions = helpAdditions(added, command);
    for (const d of compareHelpSurface(golden.stdout, actual.stdout, additions)) {
      if (d.severity === "info") infos?.push(`${command === "" ? "omzero" : command}: ${d.message}`);
      else out.push({ severity: d.severity, group, field: d.field, message: d.message });
    }
    // Lines of accepted additions are no wording difference; the rest of the text still is.
    actual = { ...actual, stdout: withoutNamedLines(golden.stdout, actual.stdout, additions) };
    text("stdout", "help text differs after normalization (the surface above is what counts)");
    text("stderr");
    return out;
  }
  const gStatus = statusLines(golden.stderr);
  const aStatus = statusLines(actual.stderr);
  if (gStatus.join("\n") !== aStatus.join("\n")) out.push({ severity: "error", group, field: "stderr error status and code", golden: gStatus, actual: aStatus });
  for (const stream of ["stdout", "stderr"] as const) {
    const gb = errorBodies(golden[stream]);
    const ab = errorBodies(actual[stream]);
    if (gb.length === 0 && ab.length === 0) continue;
    const codes = (list: typeof gb) => list.map((b) => b.code);
    const fields = (list: typeof gb) => list.map((b) => b.fields);
    if (JSON.stringify(codes(gb)) !== JSON.stringify(codes(ab))) out.push({ severity: "error", group, field: `${stream} error body code`, golden: codes(gb), actual: codes(ab) });
    else if (JSON.stringify(fields(gb)) !== JSON.stringify(fields(ab))) out.push({ severity: "error", group, field: `${stream} error body fields`, golden: fields(gb), actual: fields(ab) });
  }
  if (errorBodies(golden.stdout).length > 0) {
    // A JSON error body on stdout (`--json`): its code and field names are compared above; the messages are WORDING.
    text("stdout");
  } else if (golden.stdout !== actual.stdout) {
    out.push({
      severity: "error",
      group,
      field: "stdout",
      message: golden.stdout === "" ? "a rejected input must print nothing on stdout (the golden prints nothing)" : "differs after normalization",
      diff: diff("stdout"),
    });
  }
  if (golden.stderr !== "" && actual.stderr === "") {
    out.push({ severity: "error", group, field: "stderr", message: "empty, but the golden reports the error on stderr" });
  } else {
    text("stderr");
  }
  return out;
}

export function runCases(cases: CliCase[], options: CliOptions): Section {
  const section = newSection("cli", `${options.command} vs ${join(options.goldenDir, "index.json")}`);
  let parsed: { argv: string[]; env: Record<string, string> };
  try {
    parsed = parseCommand(options.command);
  } catch (error) {
    section.failure = (error as Error).message;
    return section;
  }
  const [cmd, ...pre] = parsed.argv as [string, ...string[]];
  if (!existsSync(cmd)) {
    section.failure = `${cmd} does not exist`;
    return section;
  }
  if (!statSync(cmd).isFile()) {
    section.failure = `${cmd} is not a file`;
    return section;
  }
  const version = detectVersion(options.command, options.timeoutSeconds);
  const server = options.server;
  const serverValues: [string, string][] = [];
  if (server.apiKey !== undefined) serverValues.push([server.apiKey, "<api_key>"]);
  if (server.serverConfig !== undefined) serverValues.push([server.serverConfig, "<server_config>"]);
  if (server.serverData !== undefined) serverValues.push([server.serverData, "<server_data>"]);
  if (server.url !== undefined) serverValues.push([server.url.replace(/\/+$/, ""), "<url>"]);
  if (server.fingerprint !== undefined) for (const form of fingerprintForms(server.fingerprint)) serverValues.push([form, "<fingerprint>"]);
  const infos: string[] = [];
  const base = mkdtempSync(join(tmpdir(), "omz-parity-cli-"));
  let ran = 0;
  let passed = 0;
  let selected = 0;
  let wordingCases = 0;
  try {
    for (const c of cases) {
      if (options.filter && !options.filter.test(c.id)) continue;
      selected++;
      const missing = missingPlaceholders(c, server);
      if (c.needs === "server" && server.url === undefined) {
        section.skipped.push({ id: c.id, reason: "needs a server: pass --live <url> (with --token and --fingerprint) or --server-profile <dir>" });
        continue;
      }
      if (c.requires === "no-installation") {
        const marker = INSTALLATION_MARKERS.find((m) => existsSync(m));
        if (marker !== undefined) {
          section.skipped.push({ id: c.id, reason: `expects no server installed on this machine, but ${marker} exists` });
          continue;
        }
      }
      if (missing.length > 0) {
        const hint = missing.includes("<server_config>") ? " (--server-config: a server on this machine)" : "";
        section.skipped.push({ id: c.id, reason: `needs ${missing.join(", ")}${hint}` });
        continue;
      }
      const named = caseFixtures(c);
      const fixtures = named.size > 0 ? options.fixtures : undefined;
      if (named.size > 0 && fixtures === undefined) {
        section.skipped.push({ id: c.id, reason: `needs the fixtures of golden/cli/${FIXTURES_FILE}, made on a live server (--live or --server-profile)` });
        continue;
      }
      ran++;
      const problem = fixtures === undefined ? undefined : fixtureProblem(named, fixtures);
      if (problem !== undefined) {
        // The case needs data the fixtures did not make: it could not run, which fails the check.
        section.findings.push({ severity: "error", group: [`${c.id}: omzero ${c.args.join(" ")}`], field: "fixtures", message: `could not run: ${problem}` });
        continue;
      }
      const s = makeScratch(base, c.id);
      const pairs = placeholders(s, server, version, false);
      const filePairs = placeholders(s, server, version, true);
      for (const [path, content] of Object.entries(c.files ?? {})) {
        const full = fill(path, filePairs, fixtures);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, fill(content, filePairs, fixtures));
      }
      const env: Record<string, string> = { ...baseEnv(s.home, s.config), ...parsed.env };
      for (const [k, v] of Object.entries(c.env)) {
        if (v === null) delete env[k];
        else env[k] = fill(v, pairs, fixtures);
      }
      const r = spawnSync(cmd, [...pre, ...c.args.map((a) => fill(a, pairs, fixtures))], {
        cwd: s.home,
        env,
        encoding: "utf8",
        timeout: options.timeoutSeconds * 1000,
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
      const ctx: NormalizeContext = {
        versions: [...options.versions, ...(version !== undefined ? [version] : [])],
        paths: [
          [s.config, "<config>"],
          [s.home, "<home>"],
        ],
        server: c.needs === "server" ? serverValues : [],
        ...(c.id.startsWith("live-call--") ? { liveCall: server.database !== undefined ? { database: server.database } : {} } : {}),
        ...(fixtures !== undefined ? { fixtures: fixturePairs(fixtures) } : {}),
      };
      const group = [`${c.id}: omzero ${c.args.join(" ")}`];
      const before = section.findings.length;
      if (r.error) {
        section.findings.push({ severity: "error", group, field: "run", message: r.error.message });
      } else {
        const exit = r.status ?? (r.signal !== null ? `signal ${r.signal}` : "unknown");
        const builtin = builtinHelpCase(c.args, c.exit, options.added ?? NO_CLI_ADDITIONS);
        if (builtin !== undefined && exit === 0 && (r.stdout ?? "").trim() !== "") {
          // v0.2.5 refused these words; the named built-in command answers with its help instead.
          infos.push(`${c.id}: added since v0.2.5: ${builtin.command} --help, a built-in command (${builtin.ref})`);
        } else {
          if (exit !== c.exit) section.findings.push({ severity: "error", group, field: "exit code", golden: c.exit, actual: exit });
          const streams = {
            golden: { stdout: normalizeText(c.stdout, ctx), stderr: normalizeText(c.stderr, ctx) },
            actual: { stdout: normalizeText(r.stdout ?? "", ctx), stderr: normalizeText(r.stderr ?? "", ctx) },
          };
          section.findings.push(...compareStreams(c, caseKind(c), streams.golden, streams.actual, group, options.strictWording === true, options.added, infos));
        }
      }
      const mine = section.findings.slice(before);
      if (mine.some((f) => f.class === "wording")) wordingCases++;
      const ok = !mine.some((f) => f.severity === "error");
      if (ok) passed++;
      if (!options.keepScratch) rmSync(s.root, { recursive: true, force: true });
    }
  } finally {
    if (!options.keepScratch) rmSync(base, { recursive: true, force: true });
    else section.notes.push(`scratch directories kept in ${base}`);
  }
  if (version !== undefined) section.notes.push(`tested binary reports version ${version} (normalized to <version>)`);
  for (const info of new Set(infos)) section.notes.push(info);
  section.stats = {
    cases: `${cases.length} golden / ${selected} selected / ${ran} run / ${passed} passed / ${section.skipped.length} skipped`,
    ...(wordingCases > 0 ? { wording: `${wordingCases} case(s) with WORDING differences` } : {}),
  };
  return section;
}
