// `omzero`'s Rust command tree is represented as `CommandDef` data.
// Commander needs an adapter to preserve CLI behavior.
// Compatibility rules cover generated external commands and `help <path…>`.
// They also cover Rust argument rules, repeated flags, `--no-x`, per-level options, and exit code 2.

import { Argument, Command, CommanderError, Option, type OutputConfiguration } from "commander";

import type { ValueParser } from "./values.ts";

export type Env = Record<string, string | undefined>;

/** Where help and errors go: a text sink, whether it is a terminal, and its width. */
export interface Stream {
  write(text: string): void;
  readonly isTerminal: boolean;
  readonly columns?: number;
}

/** The streams and environment of one run. */
export interface Io {
  readonly stdout: Stream;
  readonly stderr: Stream;
  readonly env: Env;
}

/** `Set` keeps the last value, `Append` every value, `SetTrue` is a flag. */
export type Action = "Set" | "Append" | "SetTrue";

/** An option (with `long`) or a positional argument (without). */
export interface ArgDef {
  /** The field name, `snake_case`. */
  readonly id: string;
  readonly long?: string;
  readonly help?: string;
  readonly valueName?: string;
  /** `Set` when absent. */
  readonly action?: Action;
  readonly required?: boolean;
  readonly requiredUnlessPresent?: readonly string[];
  readonly conflictsWith?: readonly string[];
  readonly requires?: readonly string[];
  readonly env?: string;
  readonly defaultValue?: string;
  /** Accepted at this command and every command below it. */
  readonly global?: boolean;
  readonly parser?: ValueParser;
}

/** Arguments that belong together: `required` wants one of them, `multiple` allows several. */
export interface GroupDef {
  readonly id: string;
  readonly args: readonly string[];
  readonly required?: boolean;
  readonly multiple?: boolean;
}

export interface CommandDef {
  readonly name: string;
  readonly about?: string;
  readonly version?: string;
  readonly args?: readonly ArgDef[];
  readonly groups?: readonly GroupDef[];
  readonly subcommands?: readonly CommandDef[];
  readonly subcommandRequired?: boolean;
  /** An unknown word (or any word after `--`) starts an external command: the rest of the line. */
  readonly allowExternalSubcommands?: boolean;
  readonly hide?: boolean;
  /** A paragraph printed after the help's lists. */
  readonly afterHelp?: string;
}

/** The values of one command level, and the level below it. */
export class ArgMatches {
  readonly args = new Map<string, unknown[]>();
  subcommand?: { readonly name: string; readonly matches: ArgMatches };
  /** The words after an external subcommand's name. */
  external?: string[];

  /** The last value of `id`. */
  one<T>(id: string): T | undefined {
    const vals = this.args.get(id);
    return vals === undefined || vals.length === 0 ? undefined : (vals[vals.length - 1] as T);
  }

  /** Every value of `id`. */
  many<T>(id: string): T[] {
    return (this.args.get(id) ?? []) as T[];
  }

  /** A `SetTrue` flag. */
  flag(id: string): boolean {
    return this.one<boolean>(id) === true;
  }
}

/** Help, the version or a refused command line: commander's code, the exit code and the text. */
export class ParseError extends Error {
  constructor(
    readonly code: string,
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(code);
    this.name = "ParseError";
  }
}

/** One parse: the output sinks and how often each option was given on each command. */
interface Ctx {
  readonly output: OutputConfiguration;
  readonly seen: Map<Command, Map<string, number>>;
  leaf?: Command;
}

const DEFS = new WeakMap<Command, CommandDef>();
/** The `help` subcommand of each command that has subcommands. */
const HELPS = new WeakMap<Command, Command>();

function argsOf(cmd: Command): readonly ArgDef[] {
  return DEFS.get(cmd)?.args ?? [];
}

function defOf(cmd: Command): CommandDef | undefined {
  return DEFS.get(cmd);
}

function positionals(cmd: Command): readonly ArgDef[] {
  return argsOf(cmd).filter((a) => a.long === undefined);
}

function flagsOf(a: ArgDef): string {
  return a.action === "SetTrue" ? `--${a.long}` : `--${a.long} <${a.valueName ?? a.id.toUpperCase()}>`;
}

/** commander's attribute of an option; `--no-x` is `x` there (read flags from `count` instead). */
function attribute(a: ArgDef): string {
  return (a.long ?? a.id).replace(/^no-/, "").replace(/[-_](.)/g, (_m, c: string) => c.toUpperCase());
}

function count(ctx: Ctx, cmd: Command, id: string): number {
  return ctx.seen.get(cmd)?.get(id) ?? 0;
}

function bump(ctx: Ctx, cmd: Command, id: string): void {
  let counts = ctx.seen.get(cmd);
  if (counts === undefined) ctx.seen.set(cmd, (counts = new Map()));
  counts.set(id, (counts.get(id) ?? 0) + 1);
}

/** The argParser of an argument: its value parser, collecting every value for `Append`. */
function argParser(a: ArgDef): ((value: string, previous: unknown) => unknown) | undefined {
  const parser = a.parser;
  if (a.action === "Append") return (value, previous) => [...((previous as unknown[] | undefined) ?? []), parser ? parser(value) : value];
  return parser && ((value: string) => parser(value));
}

function build(def: CommandDef, ctx: Ctx, globals: readonly ArgDef[]): Command {
  // Global flags are declared on every command below theirs, and each command reads only its own
  // options: else the root's `--version` would take `server update apply --version 0.3.0`.
  const args = [...(def.args ?? []), ...globals.filter((g) => !(def.args ?? []).some((a) => a.id === g.id))];
  const cmd = new Command(def.name).enablePositionalOptions().exitOverride().configureOutput(ctx.output);
  DEFS.set(cmd, { ...def, args });
  cmd.helpOption("-h, --help", "Print help");
  if (def.about !== undefined) cmd.description(def.about);
  if (def.afterHelp !== undefined) cmd.addHelpText("after", `\n${def.afterHelp}`);
  if (def.version !== undefined) cmd.version(`${def.name} ${def.version}`, "-V, --version", "Print version");
  for (const a of args) {
    const valueParser = argParser(a);
    if (a.long === undefined) {
      const name = a.valueName ?? a.id.toUpperCase();
      const arg = new Argument(a.required === true ? `<${name}>` : `[${name}]`, a.help);
      if (valueParser) arg.argParser(valueParser);
      cmd.addArgument(arg);
      continue;
    }
    const opt = new Option(flagsOf(a), a.help);
    if (valueParser) opt.argParser(valueParser);
    if (a.env !== undefined) opt.env(a.env);
    if (a.defaultValue !== undefined) opt.default(a.parser ? a.parser(a.defaultValue) : a.defaultValue);
    if (a.required === true) opt.makeOptionMandatory();
    // Conflicts between two plain options are commander's; the others are checked in `validate`.
    const others = (a.conflictsWith ?? []).filter((id) => args.some((x) => x.id === id && x.long !== undefined && !x.long.startsWith("no-")));
    if (others.length > 0 && !a.long.startsWith("no-")) opt.conflicts(others.map((id) => attribute(args.find((x) => x.id === id)!)));
    cmd.addOption(opt);
    cmd.on(`option:${a.long}`, () => bump(ctx, cmd, a.id));
  }
  const down = args.filter((a) => a.global === true);
  for (const s of def.subcommands ?? []) cmd.addCommand(build(s, ctx, down), { hidden: s.hide === true });
  if ((def.subcommands ?? []).length > 0) {
    // An explicit `help` command, so that `help help` has a screen of its own.
    const help = new Command("help").description("Print help for the command or the given subcommand(s)");
    help.argument("[COMMAND...]", "The subcommand(s) to print help for").helpOption(false).configureOutput(ctx.output);
    help.parent = cmd; // its usage line: `omzero account help`
    cmd.addHelpCommand(help);
    HELPS.set(cmd, help);
  }
  // A leaf, or a command whose subcommand is optional (`mcp`, `server update settings`), runs itself.
  if ((def.subcommands ?? []).length === 0 || def.subcommandRequired !== true) cmd.action(() => void (ctx.leaf = cmd));
  return cmd;
}

/**
 * Handles generated commands at the root and under `server`.
 * An unknown word or a word after `--` starts a generated command.
 * Remaining words become that command's arguments.
 * Only global flags can appear between command words.
 * Commander handles help, errors, and built-in commands.
 */
function routeExternal(root: CommandDef, argv: readonly string[]): ArgMatches | undefined {
  const globals = new Map((root.args ?? []).filter((a) => a.global === true).map((a) => [`--${a.long}`, a.id]));
  const top = new ArgMatches();
  let level = top;
  let cur = root;
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i]!;
    const global = globals.get(w);
    if (global !== undefined) {
      if (level.args.has(global)) return undefined; // given twice: refused by the parse
      level.args.set(global, [true]);
      continue;
    }
    const dashdash = w === "--";
    if (w.startsWith("-") && !dashdash) return undefined;
    const known = dashdash ? undefined : (cur.subcommands ?? []).find((c) => c.name === w);
    if (known !== undefined || w === "help") {
      if (known === undefined || (known.subcommands ?? []).length === 0) return undefined;
      const matches = new ArgMatches();
      level.subcommand = { name: w, matches };
      level = matches;
      cur = known;
      continue;
    }
    const name = dashdash ? argv[i + 1] : w;
    if (cur.allowExternalSubcommands !== true || name === undefined) return undefined;
    const ext = new ArgMatches();
    ext.external = argv.slice(i + (dashdash ? 2 : 1));
    level.subcommand = { name, matches: ext };
    return top;
  }
  return undefined;
}

/**
 * Walks command words and rewrites cases where commander parses them differently.
 * Parent-level flags take no value.
 * `help a b c` shows help for `a b c`, not just `a`.
 * `-hV` acts on `-h`.
 * `--` before a subcommand's name does not run it.
 * Earlier unknown words and bad arguments take precedence over later `-h`.
 */
function preflight(root: Command, argv: readonly string[]): string[] {
  const out = [...argv];
  let cur = root;
  for (let i = 0; i < out.length; i++) {
    if (/^-[hV]{2,}$/.test(out[i]!)) out[i] = out[i]!.slice(0, 2);
    const w = out[i]!;
    if (cur.commands.length === 0) return leafScan(cur, out, i);
    if (w.startsWith("-") && w !== "--") continue;
    if (w === "--") {
      const next = out[i + 1];
      if (defOf(cur)?.allowExternalSubcommands === true || next === undefined) return out;
      cur.error(`error: unexpected argument '${next}' after '--'`, { code: "commander.excessArguments" });
    }
    if (w === "help") return helpPath(cur, out, i);
    const next = cur.commands.find((c) => c.name() === w);
    if (next === undefined) return defOf(cur)?.allowExternalSubcommands === true ? out : out.slice(0, i + 1);
    cur = next;
  }
  return cur.commands.length === 0 ? leafScan(cur, out, out.length) : out;
}

/** `help <path…>` at `cur` (word `i`): the `--help` of that path; the path takes no flags. */
function helpPath(cur: Command, out: readonly string[], i: number): string[] {
  const path: string[] = [];
  let target = cur;
  for (const word of out.slice(i + 1)) {
    const next = word.startsWith("-") ? undefined : target.commands.find((c) => c.name() === word);
    if (next === undefined) {
      if (word === "help" && path.length === 0 && out.length === i + 2) {
        HELPS.get(target)?.outputHelp();
        throw new CommanderError(0, "commander.helpDisplayed", "(outputHelp)");
      }
      // At the top a word that is no built-in command may be a module: its help is `omzero <module> --help`.
      const moduleHint =
        target.parent === null && path.length === 0 && !word.startsWith("-")
          ? `\nModule commands come from the server: for their help, run \`omzero ${word} --help\`.`
          : "";
      return target.error(`error: unknown command '${word}'${moduleHint}`, { code: "commander.unknownCommand" });
    }
    path.push(word);
    target = next;
  }
  return [...out.slice(0, i), ...path, "--help"];
}

/**
 * Scans a leaf command until a help flag or `--`.
 * Unknown flags and extra positional arguments stop the scan.
 * Missing option values stop it too. Values starting with `-` also stop it.
 * That keeps commander from accepting a `-x` value or showing help before an earlier error.
 */
function leafScan(leaf: Command, out: string[], from: number): string[] {
  const args = argsOf(leaf);
  const max = positionals(leaf).length;
  let pos = 0;
  for (let i = from; i < out.length; i++) {
    const w = out[i]!;
    if (w === "--" || w === "-h" || w === "--help") break;
    if (w.startsWith("-") && w !== "-") {
      const eq = w.indexOf("=");
      const a = args.find((x) => x.long !== undefined && `--${x.long}` === (eq < 0 ? w : w.slice(0, eq)));
      if (a === undefined) return out.slice(0, i + 1);
      if (a.action !== "SetTrue" && eq < 0) {
        const value = out[i + 1];
        if (value === undefined || (value.startsWith("-") && value !== "-")) return out.slice(0, i + 1);
        i++;
      }
      continue;
    }
    if (++pos > max) return out.slice(0, i + 1);
  }
  return out;
}

/** The argument rules commander has no notion of, checked from the leaf up after the parse. */
function validate(leaf: Command, ctx: Ctx): void {
  for (let c: Command | null = leaf; c !== null; c = c.parent) {
    const cmd = c;
    const args = argsOf(cmd);
    const byId = (id: string): ArgDef | undefined => args.find((a) => a.id === id);
    const fromEnv = (a: ArgDef): boolean => a.long !== undefined && count(ctx, cmd, a.id) === 0 && cmd.getOptionValueSource(attribute(a)) === "env";
    const present = (id: string): boolean => {
      const a = byId(id);
      if (a === undefined) return false;
      if (a.long === undefined) return cmd.processedArgs[positionals(cmd).indexOf(a)] !== undefined;
      return count(ctx, cmd, id) > 0 || fromEnv(a);
    };
    const label = (id: string): string => {
      const a = byId(id)!;
      if (a.long === undefined) return `argument '${a.valueName ?? a.id.toUpperCase()}'`;
      return fromEnv(a) ? `environment variable '${a.env}'` : `option '${flagsOf(a)}'`;
    };
    const fail = (message: string, code: string): never => cmd.error(`error: ${message}`, { code });
    for (const [id, n] of ctx.seen.get(cmd) ?? []) {
      if (n > 1 && byId(id)?.action !== "Append") fail(`${label(id)} cannot be used multiple times`, "commander.repeatedOption");
    }
    for (const a of args) {
      const unless = a.requiredUnlessPresent ?? [];
      if (unless.length > 0 && !present(a.id) && !unless.some(present)) {
        fail(`required ${label(a.id)} not specified (or ${unless.map(label).join(" or ")})`, "commander.missingMandatoryOptionValue");
      }
      const missing = present(a.id) ? (a.requires ?? []).find((id) => !present(id)) : undefined;
      if (missing !== undefined) fail(`${label(a.id)} requires ${label(missing)}`, "commander.missingMandatoryOptionValue");
      const conflict = present(a.id) ? (a.conflictsWith ?? []).find(present) : undefined;
      if (conflict !== undefined) fail(`${label(a.id)} cannot be used with ${label(conflict)}`, "commander.conflictingOption");
    }
    for (const g of defOf(cmd)?.groups ?? []) {
      const given = g.args.filter(present);
      if (g.required === true && given.length === 0) fail(`required ${g.args.map(label).join(" or ")} not specified`, "commander.missingMandatoryOptionValue");
      if (g.multiple !== true && given.length > 1) fail(`${label(given[0]!)} cannot be used with ${label(given[1]!)}`, "commander.conflictingOption");
    }
  }
}

/** commander's parse state as matches from the root to the leaf. */
function matchesOf(leaf: Command, ctx: Ctx): ArgMatches {
  let below: { name: string; matches: ArgMatches } | undefined;
  for (let c: Command | null = leaf; c !== null; c = c.parent) {
    const m = new ArgMatches();
    positionals(c).forEach((a, i) => {
      const v: unknown = c!.processedArgs[i];
      if (v !== undefined) m.args.set(a.id, [v]);
    });
    for (const a of argsOf(c)) {
      if (a.long === undefined) continue;
      const v: unknown = a.action === "SetTrue" ? count(ctx, c, a.id) > 0 || undefined : c.getOptionValue(attribute(a));
      if (v !== undefined) m.args.set(a.id, Array.isArray(v) ? v : [v]);
    }
    m.subcommand = below;
    below = { name: c.name(), matches: m };
  }
  return below!.matches;
}

interface Outcome {
  readonly matches?: ArgMatches;
  readonly error?: CommanderError;
  readonly stdout: string;
  readonly stderr: string;
}

function run(def: CommandDef, argv: readonly string[], env: Env, widths: { out?: number; err?: number }): Outcome {
  let stdout = "";
  let stderr = "";
  const ctx: Ctx = {
    output: {
      writeOut: (s) => void (stdout += s),
      writeErr: (s) => void (stderr += s),
      // Not a terminal: a width below commander's minWidthToWrap, so help lines are not wrapped
      // (as clap printed them to a pipe).
      getOutHelpWidth: () => widths.out ?? 0,
      getErrHelpWidth: () => widths.err ?? 0,
    },
    seen: new Map(),
  };
  // The generated commands, the most common lines, need no command tree.
  const external = routeExternal(def, argv);
  if (external !== undefined) return { matches: external, stdout, stderr };
  const root = build(def, ctx, []);
  // commander reads option environment variables from process.env.
  const saved = process.env;
  if (env !== saved) process.env = { ...env };
  try {
    root.parse(preflight(root, argv), { from: "user" });
    if (ctx.leaf === undefined) throw new Error("internal error: the command line ran no command");
    validate(ctx.leaf, ctx);
    return { matches: matchesOf(ctx.leaf, ctx), stdout, stderr };
  } catch (error) {
    if (error instanceof CommanderError) return { error, stdout, stderr: stderr + hintFor(error) };
    throw error;
  } finally {
    process.env = saved;
  }
}

/** A line after commander's error for options people expect but omzero takes from the environment. */
function hintFor(error: CommanderError): string {
  if (error.code !== "commander.unknownOption") return "";
  if (/'--profile'/.test(error.message)) return "hint: choose the profile with OMZ_PROFILE=<name>, e.g. OMZ_PROFILE=work omzero people list\n";
  if (/'--url'/.test(error.message)) return "hint: choose the server with a profile (OMZ_PROFILE=<name>) or OMZ_URL=<url>\n";
  return "";
}

/** Exit 0 for help and the version, 2 for a refused command line (commander uses 1). */
function exitOf(error: CommanderError): number {
  return error.code === "commander.helpDisplayed" || error.code === "commander.version" ? 0 : 2;
}

/** Parses `argv` (without the binary name): the matches, or a thrown `ParseError`. */
export function tryParse(def: CommandDef, argv: readonly string[], env: Env): ArgMatches {
  const outcome = run(def, argv, env, {});
  if (outcome.matches !== undefined) return outcome.matches;
  const error = outcome.error!;
  throw new ParseError(error.code, exitOf(error), outcome.stdout, outcome.stderr);
}

/** Parses `argv`: the matches, or the exit code after help, the version or the error was printed. */
export function parse(def: CommandDef, argv: readonly string[], io: Io): { readonly matches: ArgMatches } | { readonly exit: number } {
  const outcome = run(def, argv, io.env, { out: io.stdout.columns, err: io.stderr.columns });
  if (outcome.matches !== undefined) return { matches: outcome.matches };
  // A reader that closed the pipe does not make the help or the error fail.
  try {
    if (outcome.stdout !== "") io.stdout.write(outcome.stdout);
    if (outcome.stderr !== "") io.stderr.write(outcome.stderr);
  } catch {
    // ignored, as clap's `let _ = self.print()` did
  }
  return { exit: exitOf(outcome.error!) };
}
