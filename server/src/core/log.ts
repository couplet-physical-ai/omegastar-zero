//! Server logging in tracing-subscriber's default `fmt` shape, on stderr:
//! `2026-12-19T10:00:00.123456Z  INFO omz_server: serving listen=0.0.0.0:7443 mode=Setup`.
//! Colors only when stderr is a terminal, as `with_ansi(stderr.is_terminal())`. The filter is `RUST_LOG`
//! (`info,omz_docs=debug` style directives), default `info`.

import { logTimestamp } from "./time.ts";

const LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
export type Level = (typeof LEVELS)[number];

interface Filter {
  fallback: number;
  targets: [string, number][];
}

function levelIndex(text: string): number | undefined {
  const lower = text.trim().toLowerCase();
  if (lower === "off") return -1;
  const index = LEVELS.indexOf(lower as Level);
  return index === -1 ? undefined : index;
}

function parseFilter(spec: string | undefined): Filter {
  const filter: Filter = { fallback: 2, targets: [] };
  for (const directive of (spec ?? "info").split(",")) {
    const text = directive.trim();
    if (text === "") continue;
    const at = text.lastIndexOf("=");
    if (at === -1) {
      const level = levelIndex(text);
      if (level !== undefined) filter.fallback = level;
      else filter.targets.push([text, 4]);
      continue;
    }
    const level = levelIndex(text.slice(at + 1));
    if (level !== undefined) filter.targets.push([text.slice(0, at), level]);
  }
  filter.targets.sort((a, b) => b[0].length - a[0].length);
  return filter;
}

let filter = parseFilter(process.env["RUST_LOG"]);
const ansi = Boolean(process.stderr.isTTY);

/// Re-reads `RUST_LOG` (tests change it).
export function reloadLevel(): void {
  filter = parseFilter(process.env["RUST_LOG"]);
}

function enabled(level: Level, target: string): boolean {
  const index = LEVELS.indexOf(level);
  for (const [prefix, max] of filter.targets) {
    if (target === prefix || target.startsWith(`${prefix}::`)) return index <= max;
  }
  return index <= filter.fallback;
}

const COLORS: Record<Level, string> = { error: "31", warn: "33", info: "32", debug: "34", trace: "35" };

/// A `Debug` field follows Rust formatting, such as `field = "text"` or `field = ?value` in tracing macros.
/// Strings use quotes and `escape_debug` escapes.
/// Plain `%field` values use `Display` and omit quotes.
export class DebugField {
  constructor(readonly value: unknown) {}
}

/// `?field` / a plain `&str` field in tracing: quoted. `log.info("reconcile", { action: dbg("reconcile") })`
/// writes `action="reconcile"`.
export function dbg(value: unknown): DebugField {
  return new DebugField(value);
}

/// What `char::escape_debug` escapes besides the named escapes: grapheme extenders and every character
/// `core::unicode::printable` calls unprintable (controls, format, private use, unassigned, line/paragraph separators).
/// Spaces other than U+0020 count as unprintable too.
const UNPRINTABLE = /^(?! )[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zs}\p{Zl}\p{Zp}\p{Grapheme_Extend}]$/u;

/// Rust's `<str as Debug>::fmt`.
export function debugStr(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\0") out += "\\0";
    else if (UNPRINTABLE.test(ch)) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

/// A field value as `%value` (Display) shows it: strings raw, errors by message, the rest as JSON;
/// [`DebugField`]s as `Debug`.
function show(value: unknown): string {
  if (value instanceof DebugField) {
    return typeof value.value === "string" ? debugStr(value.value) : show(value.value);
  }
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value) ?? String(value);
}

function write(level: Level, target: string, message: string, fields?: Record<string, unknown>): void {
  if (!enabled(level, target)) return;
  const label = level.toUpperCase().padStart(5, " ");
  const pairs = Object.entries(fields ?? {}).filter(([, v]) => v !== undefined);
  let line: string;
  if (ansi) {
    const kv = pairs.map(([k, v]) => ` \u001b[3m${k}\u001b[0m\u001b[2m=\u001b[0m${show(v)}`).join("");
    line = `\u001b[2m${logTimestamp()}\u001b[0m \u001b[${COLORS[level]}m${label}\u001b[0m \u001b[2m${target}\u001b[0m\u001b[2m:\u001b[0m ${message}${kv}\n`;
  } else {
    const kv = pairs.map(([k, v]) => ` ${k}=${show(v)}`).join("");
    line = `${logTimestamp()} ${label} ${target}: ${message}${kv}\n`;
  }
  process.stderr.write(line);
}

/// A logger for one target, such as `omz_server` (the Rust crate name the messages came from).
export function logger(target: string) {
  return {
    error: (message: string, fields?: Record<string, unknown>) => write("error", target, message, fields),
    warn: (message: string, fields?: Record<string, unknown>) => write("warn", target, message, fields),
    info: (message: string, fields?: Record<string, unknown>) => write("info", target, message, fields),
    debug: (message: string, fields?: Record<string, unknown>) => write("debug", target, message, fields),
    trace: (message: string, fields?: Record<string, unknown>) => write("trace", target, message, fields),
    enabled: (level: Level) => enabled(level, target),
  };
}

export type Logger = ReturnType<typeof logger>;
