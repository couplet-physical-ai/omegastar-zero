// CLI comparisons follow golden/cli/README.md under "Comparing".
// BEHAVIOUR covers exit codes for accepted and rejected input, successful stdout data, and the version.
// It also covers the help surface: subcommands, options, and positional arguments.
// For HTTP errors, it covers status and code in `error: <status> <code>: <message>` lines and JSON bodies.
// WORDING covers error messages, hints, help layout, and phrasing.
// Phrasing can follow the argument-parsing library used by the port.

import { propertyPointer } from "./properties.ts";

export type CaseKind = "success" | "help" | "version" | "error";

const HELP_PREFIXES = ["help--", "help-short--", "help-cmd--", "help-sub--", "live-module--", "live-op--", "live--"];

/** error: a non-zero golden exit; version: version-- ids; help: help listings; success: everything else. */
export function caseKind(c: { id: string; args: string[]; exit: number }): CaseKind {
  if (c.exit !== 0) return "error";
  if (c.id.startsWith("version--")) return "version";
  if (HELP_PREFIXES.some((p) => c.id.startsWith(p)) || c.args.includes("--help") || c.args.includes("-h") || c.args[0] === "help") return "help";
  return "success";
}

export interface HelpSurface {
  /**
   * Subcommand names (clap `Commands:`), command phrases (a generated listing: `  people teams list  …`)
   * or the command a generated operation help describes (`people get <id>`).
   */
  commands: string[];
  /** True when the golden lists them under a clap `Commands:` heading (extra names are then detectable). */
  commandsSection: boolean;
  /** Options in option position: the flag column of each option line. */
  options: string[];
  /** Positional argument names from `Arguments:` and the usage line, without OPTIONS and COMMAND. */
  positionals: string[];
}

const LONG = /(?<![A-Za-z0-9_-])--[a-z0-9][a-z0-9-]*/g;
const SHORT = /(?<![A-Za-z0-9_./-])-[a-zA-Z](?![A-Za-z0-9_-])/g;
const NOT_POSITIONAL = new Set(["options", "command", "subcommand"]);

/** Every option token anywhere in a text: long options and short ones in option position. */
export function optionTokens(text: string): Set<string> {
  return new Set([...(text.match(LONG) ?? []), ...(text.match(SHORT) ?? [])]);
}

function flagColumn(line: string): string {
  return line.trim().split(/\s{2,}/)[0] ?? "";
}

/**
 * The options a help text declares: the flag column of its option lines and its usage line.
 * Prose (a description quoting `bash -s -- <code>`) declares nothing.
 */
export function declaredOptions(text: string): Set<string> {
  const lines = text.split("\n");
  const out = optionTokens(usageText(lines));
  for (const line of lines) if (/^\s+-/.test(line)) for (const t of optionTokens(flagColumn(line))) out.add(t);
  return out;
}

/** The usage text: `Usage:` and its continuation lines, or the first line of a generated `live-op` help. */
function usageText(lines: string[]): string {
  const at = lines.findIndex((l) => l.startsWith("Usage:"));
  if (at >= 0) {
    const out = [lines[at] ?? ""];
    for (let i = at + 1; i < lines.length && /^\s+\S/.test(lines[i] ?? ""); i++) out.push(lines[i] ?? "");
    return out.join("\n");
  }
  const first = lines[0] ?? "";
  return /^\S/.test(first) ? first : "";
}

/** `<NAME>` / `[NAME]` tokens of a usage text, minus option values (`--url <URL>`). */
function usagePositionals(usage: string): string[] {
  const out: string[] = [];
  for (const m of usage.matchAll(/[<[]([A-Za-z0-9_-]+)[>\]](?:\.\.\.)?/g)) {
    const before = usage.slice(0, m.index).trimEnd();
    if (/(?:^|[\s[|])--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(before)) continue;
    const name = m[1] ?? "";
    if (!NOT_POSITIONAL.has(name.toLowerCase())) out.push(name);
  }
  return out;
}

/** The surface of a golden help text: clap's format, or the generated `live-op`/`live-module` listings. */
export function parseGoldenHelp(text: string): HelpSurface {
  const lines = text.split("\n");
  const commands: string[] = [];
  const options: string[] = [];
  const positionals: string[] = [];
  let heading = "";
  let commandsSection = false;
  const usage = usageText(lines);
  const listing = usage === "" && lines.some((l) => l.trim() !== "");
  for (const line of lines) {
    const h = /^([A-Z][A-Za-z ]*):\s*$/.exec(line);
    if (h) {
      heading = h[1] ?? "";
      if (heading === "Commands") commandsSection = true;
      continue;
    }
    if (line.trim() === "") {
      heading = "";
      continue;
    }
    if (/^\s+-/.test(line)) {
      for (const t of optionTokens(flagColumn(line))) if (!options.includes(t)) options.push(t);
      continue;
    }
    if (heading === "Commands") {
      const m = /^ {2}(\S+)(?:\s{2,}|\s*$)/.exec(line);
      if (m?.[1] !== undefined) commands.push(m[1]);
    } else if (heading === "Arguments") {
      const m = /^\s+[<[]([A-Za-z0-9_-]+)[>\]]/.exec(line);
      if (m?.[1] !== undefined) positionals.push(m[1]);
    } else if (listing) {
      const m = /^ {2}(\S(?:.*?\S)?)(?:\s{2,}|\s*$)/.exec(line);
      if (m?.[1] !== undefined) commands.push(m[1]);
    }
  }
  for (const p of usagePositionals(usage)) if (!positionals.some((q) => sameName(p, q))) positionals.push(p);
  // A generated operation help (`people get <id>` on its first line) names its own command.
  if (usage !== "" && !usage.startsWith("Usage:")) {
    const name: string[] = [];
    for (const w of usage.trim().split(/\s+/)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(w)) break;
      name.push(w);
    }
    if (name.length > 0) commands.push(name.join(" "));
  }
  return { commands, commandsSection, options, positionals };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A command name or phrase as whole words, any whitespace between the words. */
export function hasWords(text: string, phrase: string): boolean {
  const words = phrase.trim().split(/\s+/).map(escape).join("\\s+");
  return new RegExp(`(?<![A-Za-z0-9_-])${words}(?![A-Za-z0-9_-])`).test(text);
}

function normalizeName(s: string): string {
  return s.toLowerCase().replaceAll("_", "-");
}

function sameName(a: string, b: string): boolean {
  return normalizeName(a) === normalizeName(b);
}

/** Every `<name>` / `[name]` in a text (any case, `...` allowed): another library's positionals. */
function bracketNames(text: string): string[] {
  return [...text.matchAll(/[<[]([A-Za-z0-9_-]+)(?:\.\.\.)?[>\]]/g)].map((m) => m[1] ?? "");
}

/** Command names listed under a commands heading of any library (`Commands:`, `commands:`, `Subcommands:`). */
function listedCommands(text: string): string[] | undefined {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*(?:available\s+)?(?:sub)?commands\s*:?\s*$/i.test(l));
  if (at < 0) return undefined;
  const out: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/^\s+\S/.test(line)) break;
    const m = /^\s+([A-Za-z0-9][A-Za-z0-9_-]*)/.exec(line);
    if (m?.[1] !== undefined) out.push(m[1]);
  }
  return out;
}

/** True for a generated listing (`omzero sign --help` with a server): rows, no `Usage:` line. */
export function isListing(text: string): boolean {
  const lines = text.split("\n");
  return usageText(lines) === "" && lines.some((l) => l.trim() !== "");
}

/** The command phrases of a generated listing, in order (`  sign info   Whether…` → `sign info`). */
export function listingRows(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (/^([A-Z][A-Za-z ]*):\s*$/.test(line) || line.trim() === "" || /^\s+-/.test(line)) continue;
    const m = /^ {2}(\S(?:.*?\S)?)(?:\s{2,}|\s*$)/.exec(line);
    if (m?.[1] !== undefined) out.push(m[1]);
  }
  return out;
}

export interface SurfaceDiff {
  /** info: an addition named in golden/added-0.3.0.json (`cli`), shown and never counted. */
  severity: "error" | "warning" | "info";
  field: string;
  message: string;
}

/** An option v0.2.5's `omzero <command>` lacks, added on purpose since (golden/added-0.3.0.json, `cli`). */
export interface AddedOption {
  command: string;
  option: string;
  reason: string;
  ref: string;
}

/**
 * A command (`drive`, `people teams`, `sign nda create`) v0.2.5 lacks, added on purpose since.
 * In a generated listing (`omzero sign --help`) the row must follow the row `after` names (absent: the first row).
 */
export interface AddedCommand {
  command: string;
  after?: string;
  /** A hand-written command of omzero; v0.2.5 refused its words, since the built-in parent hid the generated command. */
  builtin?: boolean;
  reason: string;
  ref: string;
}

/** A JSON scalar: a value of one added row. */
export type RowValue = string | number | boolean | null;

/**
 * A record (`id` drive) v0.2.5's successful stdout lacks in the named `cases`, added on purpose since. It sits
 * right after the record whose `id` is `after`: an item of a JSON `items` list, or a table row (its ID column).
 * Every v0.2.5 byte around it stays exact.
 */
export interface AddedRow {
  id: string;
  after: string;
  cases: string[];
  value: Record<string, RowValue>;
  reason: string;
  ref: string;
}

/**
 * Response properties the JSON stdout of the named `cases` gains since v0.2.5, each with its pinned value.
 * They go into every object the pointer `at` selects, at their place in key order.
 * In `at`, `*` is every element of an array, and "" is the whole answer.
 * Then the stdout is compared byte for byte.
 */
export interface AddedProperties {
  cases: string[];
  at: string;
  values: Record<string, unknown>;
  reason: string;
  ref: string;
}

/**
 * golden/added-0.3.0.json, key `cli`: CLI additions since v0.2.5, the way golden/migrations-added.json names migrations.
 * golden/cli stays the v0.2.5 record; a listed addition is reported as an info line, not a difference.
 */
export interface CliAdded {
  options: AddedOption[];
  commands: AddedCommand[];
  rows: AddedRow[];
  properties: AddedProperties[];
}

export const NO_CLI_ADDITIONS: CliAdded = { options: [], commands: [], rows: [], properties: [] };

function addedList<T>(value: unknown, key: string, fields: (keyof T & string)[]): T[] {
  const list = (value as Record<string, unknown>)[key] ?? [];
  if (!Array.isArray(list)) throw new Error(`cli additions: ${key} must be an array`);
  return list.map((item, i) => {
    const o = item as Record<string, unknown>;
    for (const f of fields) if (typeof o?.[f] !== "string" || o[f] === "") throw new Error(`cli additions: ${key}[${i}].${f} must be a non-empty string`);
    return item as T;
  });
}

function isScalar(v: unknown): v is RowValue {
  return v === null || ["string", "number", "boolean"].includes(typeof v);
}

export function parseCliAdded(value: unknown): CliAdded {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("cli additions: expected an object");
  const commands = addedList<AddedCommand>(value, "commands", ["command", "reason", "ref"]);
  commands.forEach((c, i) => {
    if (c.after !== undefined && (typeof c.after !== "string" || c.after === "")) throw new Error(`cli additions: commands[${i}].after must be a non-empty string`);
  });
  const rows = addedList<AddedRow>(value, "rows", ["id", "after", "reason", "ref"]);
  rows.forEach((r, i) => {
    if (!Array.isArray(r.cases) || r.cases.length === 0 || !r.cases.every((c) => typeof c === "string" && c !== "")) {
      throw new Error(`cli additions: rows[${i}].cases must be a non-empty array of case ids`);
    }
    const v = r.value as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.values(v).every(isScalar)) throw new Error(`cli additions: rows[${i}].value must be an object of JSON scalars`);
    if (r.value.id !== r.id) throw new Error(`cli additions: rows[${i}].value.id must be "${r.id}"`);
  });
  const properties = addedList<AddedProperties>(value, "properties", ["reason", "ref"]);
  properties.forEach((p, i) => {
    if (!Array.isArray(p.cases) || p.cases.length === 0 || !p.cases.every((c) => typeof c === "string" && c !== "")) {
      throw new Error(`cli additions: properties[${i}].cases must be a non-empty array of case ids`);
    }
    if (typeof p.at !== "string") throw new Error(`cli additions: properties[${i}].at must be a JSON pointer ("" for the whole answer)`);
    try {
      propertyPointer(p.at);
    } catch (error) {
      throw new Error(`cli additions: properties[${i}].at: ${(error as Error).message}`, { cause: error });
    }
    const v = p.values as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v) || Object.keys(v).length === 0) throw new Error(`cli additions: properties[${i}].values must be an object of property → value`);
  });
  return { options: addedList<AddedOption>(value, "options", ["command", "option", "reason", "ref"]), commands, rows, properties };
}

/**
 * The named built-in command whose help a case asks for, when v0.2.5 refused it: `setup retry --help` exited 2.
 * Only an exact match counts. The case must ask for help and name exactly a `builtin` command.
 */
export function builtinHelpCase(args: readonly string[], goldenExit: number, added: CliAdded): AddedCommand | undefined {
  if (goldenExit === 0) return undefined;
  const asksHelp = args.some((a) => a === "--help" || a === "-h") || args.includes("help");
  if (!asksHelp) return undefined;
  const command = caseCommand(args);
  return added.commands.find((c) => c.builtin === true && c.command === command);
}

/** The command a help case describes: its words before the first option, without the word `help`. */
export function caseCommand(args: readonly string[]): string {
  const words: string[] = [];
  for (const a of args) {
    if (a.startsWith("-")) break;
    words.push(a);
  }
  // clap's `help` subcommand: `help server`, `server help` and `server help domain` describe `server` and `server domain`.
  return words.filter((w) => w !== "help").join(" ");
}

/**
 * What the named additions allow in the help of one command: its added options and the names of its added subcommands
 * (a clap `Commands:` list). They also allow its added command phrases (a generated listing, `sign nda create`).
 */
export interface HelpAdditions {
  options: ReadonlyMap<string, AddedOption>;
  commands: ReadonlyMap<string, AddedCommand>;
  listing: ReadonlyMap<string, AddedCommand>;
}

export function helpAdditions(added: CliAdded, command: string): HelpAdditions {
  const options = new Map(added.options.filter((o) => o.command === command).map((o) => [o.option, o] as const));
  const commands = new Map<string, AddedCommand>();
  const listing = new Map<string, AddedCommand>();
  for (const c of added.commands) {
    const words = c.command.split(" ");
    const name = words.pop() ?? "";
    if (words.join(" ") === command) commands.set(name, c);
    if (command !== "" && c.command.startsWith(`${command} `)) listing.set(c.command, c);
  }
  return { options, commands, listing };
}

const NO_HELP_ADDITIONS: HelpAdditions = { options: new Map(), commands: new Map(), listing: new Map() };

/**
 * The actual help text without the lines of named additions: rows of named commands in a generated listing,
 * and option lines whose every flag is a named added option. What is left is compared with the golden as WORDING.
 */
export function withoutNamedLines(goldenText: string, actualText: string, added: HelpAdditions): string {
  const goldenRows = new Set(isListing(goldenText) ? listingRows(goldenText) : []);
  const mentioned = optionTokens(goldenText);
  return actualText
    .split("\n")
    .filter((line) => {
      if (/^\s+-/.test(line)) {
        const flags = [...optionTokens(flagColumn(line))];
        return !(flags.length > 0 && flags.every((f) => added.options.has(f) && !mentioned.has(f)));
      }
      const row = listingRows(line)[0];
      return !(isListing(goldenText) && row !== undefined && added.listing.has(row) && !goldenRows.has(row));
    })
    .join("\n");
}

/**
 * Rows of a generated listing the golden lacks. A named one is info when it follows the row its entry names,
 * and an error anywhere else (or twice). An unnamed one is an error.
 */
function listingDiffs(goldenText: string, actualText: string, added: HelpAdditions): SurfaceDiff[] {
  const golden = new Set(listingRows(goldenText));
  const rows = listingRows(actualText);
  const out: SurfaceDiff[] = [];
  const unnamed: string[] = [];
  rows.forEach((row, at) => {
    if (golden.has(row)) return;
    const a = added.listing.get(row);
    if (a === undefined) {
      unnamed.push(row);
      return;
    }
    const prev = at > 0 ? rows[at - 1] : undefined;
    if (rows.indexOf(row) !== at) out.push({ severity: "error", field: "help commands", message: `added since v0.2.5, listed more than once: ${row}` });
    else if (prev !== a.after) {
      out.push({ severity: "error", field: "help commands", message: `added since v0.2.5 but out of place: ${row} follows ${prev ?? "nothing"}, named after ${a.after ?? "nothing"}` });
    } else out.push({ severity: "info", field: "help commands", message: `added since v0.2.5: ${row} (${a.ref})` });
  });
  if (unnamed.length > 0) out.push({ severity: "error", field: "help commands", message: `only in actual: ${unnamed.join(", ")}` });
  return out;
}

const HELP_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

/**
 * Compares the golden help surface with any help text.
 * Every golden subcommand, option, and positional must appear in the actual text.
 * An option absent from the golden is an error, except --help, -h, --version, and -V.
 * Those four extra options produce warnings.
 * An actual-only subcommand is an error unless it is named; the library's own `help` subcommand is a warning.
 * Options and subcommands named in `added` (golden/added-0.3.0.json, `cli`) produce info lines instead.
 * In a generated listing, a row the golden lacks is an error unless it is named and sits after the row named
 * for it; then it is an info line.
 */
export function compareHelpSurface(goldenText: string, actualText: string, added: HelpAdditions = NO_HELP_ADDITIONS): SurfaceDiff[] {
  const g = parseGoldenHelp(goldenText);
  const out: SurfaceDiff[] = [];
  const missingCommands = g.commands.filter((c) => !hasWords(actualText, c));
  if (missingCommands.length > 0) out.push({ severity: "error", field: "help commands", message: `missing in actual: ${missingCommands.join(", ")}` });
  if (isListing(goldenText)) out.push(...listingDiffs(goldenText, actualText, added));
  if (g.commandsSection) {
    const listed = (listedCommands(actualText) ?? []).filter((c) => !g.commands.includes(c));
    const extra = listed.filter((c) => !added.commands.has(c));
    for (const c of new Set(listed.filter((n) => added.commands.has(n)))) {
      const a = added.commands.get(c);
      out.push({ severity: "info", field: "help commands", message: `added since v0.2.5: ${c} (${a?.ref ?? ""})` });
    }
    // The argument library's own `help` subcommand is a warning, as --help is; any other unnamed subcommand is an error.
    const extraReal = [...new Set(extra)].filter((c) => c !== "help");
    if (extraReal.length > 0) out.push({ severity: "error", field: "help commands", message: `only in actual: ${extraReal.join(", ")}` });
    if (extra.includes("help")) out.push({ severity: "warning", field: "help commands", message: "only in actual: help" });
  }
  const actualOptions = optionTokens(actualText);
  const missingOptions = g.options.filter((o) => !actualOptions.has(o));
  if (missingOptions.length > 0) out.push({ severity: "error", field: "help options", message: `missing in actual: ${missingOptions.join(", ")}` });
  const mentioned = optionTokens(goldenText);
  // Only options the actual help declares can be extra; prose may quote any flag.
  const extraOptions = [...declaredOptions(actualText)].filter((o) => !mentioned.has(o));
  for (const o of extraOptions.filter((x) => added.options.has(x))) {
    out.push({ severity: "info", field: "help options", message: `added since v0.2.5: ${o} (${added.options.get(o)?.ref ?? ""})` });
  }
  const extraReal = extraOptions.filter((o) => !HELP_FLAGS.has(o) && !added.options.has(o));
  const extraHelp = extraOptions.filter((o) => HELP_FLAGS.has(o));
  if (extraReal.length > 0) out.push({ severity: "error", field: "help options", message: `only in actual: ${extraReal.join(", ")}` });
  if (extraHelp.length > 0) out.push({ severity: "warning", field: "help options", message: `only in actual: ${extraHelp.join(", ")}` });
  const names = bracketNames(actualText);
  const missingPositionals = g.positionals.filter((p) => !names.some((n) => sameName(n, p)));
  if (missingPositionals.length > 0) out.push({ severity: "error", field: "help arguments", message: `missing in actual: ${missingPositionals.map((p) => `<${p}>`).join(", ")}` });
  return out;
}

/** `error: <status> <code>: …` lines, as `<status> <code>`. */
export function statusLines(text: string): string[] {
  return [...text.matchAll(/^error: (\d{3}) ([A-Za-z0-9_.-]+):/gm)].map((m) => `${m[1]} ${m[2]}`);
}

export interface ErrorBody {
  code: string;
  /** Names of the fields that failed validation (`fields` keys, or `field`/`name` of its items). */
  fields: string[];
}

function errorBodyOf(value: unknown): ErrorBody | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const inner = o.error;
  if (typeof inner === "object" && inner !== null && !Array.isArray(inner) && typeof (inner as Record<string, unknown>).code === "string") return errorBodyOf(inner);
  if (typeof o.code !== "string") return undefined;
  let fields: string[] = [];
  if (Array.isArray(o.fields)) {
    fields = o.fields.flatMap((f) => {
      if (typeof f !== "object" || f === null) return [];
      const r = f as Record<string, unknown>;
      const n = r.field ?? r.name;
      return typeof n === "string" ? [n] : [];
    });
  } else if (typeof o.fields === "object" && o.fields !== null) fields = Object.keys(o.fields);
  return { code: o.code, fields: fields.toSorted() };
}

function parseJsonValue(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** JSON error bodies (`{"error":{"code",…}}` or `{"code","message","hint","fields"}`): the whole text, else each line. */
export function errorBodies(text: string): ErrorBody[] {
  const whole = errorBodyOf(parseJsonValue(text.trim()));
  if (whole) return [whole];
  const out: ErrorBody[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    const body = errorBodyOf(parseJsonValue(t));
    if (body) out.push(body);
  }
  return out;
}
