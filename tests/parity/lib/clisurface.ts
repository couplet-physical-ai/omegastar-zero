// CLI comparisons follow golden/cli/README.md under "Comparing".
// BEHAVIOUR covers exit codes for accepted and rejected input, successful stdout data, and the version.
// It also covers the help surface: subcommands, options, and positional arguments.
// For HTTP errors, it covers status and code in `error: <status> <code>: <message>` lines and JSON bodies.
// WORDING covers error messages, hints, help layout, and phrasing.
// Phrasing can follow the argument-parsing library used by the port.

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

export interface SurfaceDiff {
  severity: "error" | "warning";
  field: string;
  message: string;
}

const HELP_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

/**
 * Compares the golden help surface with any help text.
 * Every golden subcommand, option, and positional must appear in the actual text.
 * An option absent from the golden is an error, except --help, -h, --version, and -V.
 * Those four extra options produce warnings.
 * An actual-only subcommand produces a warning.
 */
export function compareHelpSurface(goldenText: string, actualText: string): SurfaceDiff[] {
  const g = parseGoldenHelp(goldenText);
  const out: SurfaceDiff[] = [];
  const missingCommands = g.commands.filter((c) => !hasWords(actualText, c));
  if (missingCommands.length > 0) out.push({ severity: "error", field: "help commands", message: `missing in actual: ${missingCommands.join(", ")}` });
  if (g.commandsSection) {
    const extra = (listedCommands(actualText) ?? []).filter((c) => !g.commands.includes(c));
    if (extra.length > 0) out.push({ severity: "warning", field: "help commands", message: `only in actual: ${[...new Set(extra)].join(", ")}` });
  }
  const actualOptions = optionTokens(actualText);
  const missingOptions = g.options.filter((o) => !actualOptions.has(o));
  if (missingOptions.length > 0) out.push({ severity: "error", field: "help options", message: `missing in actual: ${missingOptions.join(", ")}` });
  const mentioned = optionTokens(goldenText);
  const extraOptions = [...actualOptions].filter((o) => !mentioned.has(o));
  const extraReal = extraOptions.filter((o) => !HELP_FLAGS.has(o));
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
