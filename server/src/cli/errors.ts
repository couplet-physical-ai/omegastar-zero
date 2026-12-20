// CLI errors: usage errors (exit 2), API errors (exit 1) and anyhow-style context chains.

import { getSystemErrorMessage } from "node:util";

/** Wrong arguments; exits 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** A [`UsageError`] with `message`. */
export function usage(message: string): UsageError {
  return new UsageError(message);
}

/** A failed API call, shown as status, code, message and hint; exits 1. */
export class ApiError extends Error {
  override name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    override readonly message: string,
    readonly hint: string,
  ) {
    super(message);
  }

  /** `{status} {code}: {message}`, then `hint: {hint}` on a new line when there is one. The message is in plain words. */
  display(): string {
    const head = `${this.status} ${this.code}: ${plainMessage(this.message)}`;
    return this.hint === "" ? head : `${head}\nhint: ${this.hint}`;
  }

  override toString(): string {
    return this.display();
  }
}

/** anyhow's `.context(message)`: `message`, caused by `cause`. */
export class ContextError extends Error {
  override name = "ContextError";

  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

type Message = string | (() => string);

/** `error.context(message)`. */
export function context(message: Message, error: unknown): ContextError {
  return new ContextError(typeof message === "function" ? message() : message, error);
}

/** `f().with_context(|| message)`: wraps anything `f` throws. */
export function withContext<T>(message: Message, f: () => T): T {
  try {
    return f();
  } catch (error) {
    throw context(message, error);
  }
}

/** [`withContext`] for an async `f`. */
export async function withContextAsync<T>(message: Message, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (error) {
    throw context(message, error);
  }
}

/** `anyhow::bail!(message)`. */
export function bail(message: string): never {
  throw new Error(message);
}

/** One error's own text, without its causes. A system error reads as the system's text, without its code and path. */
export function displayError(error: unknown): string {
  if (error instanceof ApiError) return error.display();
  if (isSystemError(error)) return getSystemErrorMessage(error.errno);
  return error instanceof Error ? error.message : String(error);
}

/** An error from a system call, such as a file that is missing or not readable. */
function isSystemError(error: unknown): error is Error & { errno: number; syscall: string } {
  if (!(error instanceof Error)) return false;
  const { errno, syscall } = error as { errno?: unknown; syscall?: unknown };
  return typeof errno === "number" && errno < 0 && typeof syscall === "string";
}

/** The next error in the chain: a `source` property when the error has one, else `cause`. */
function sourceOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const own = (error as { source?: unknown }).source;
  if (own !== undefined && own !== null && own !== error) return own;
  return error instanceof Error ? error.cause : undefined;
}

/** The error and its causes, outermost first, stopping at a cycle. */
function* causes(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  for (let current = error; current !== undefined && current !== null && !seen.has(current); current = sourceOf(current)) {
    seen.add(current);
    yield current;
  }
}

/** anyhow `{:#}`: the text of every error in the chain, joined with `: `. */
export function chain(error: unknown): string {
  return Array.from(causes(error), displayError).join(": ");
}

/** anyhow `downcast_ref`: the first error in the chain that is a `kind`. */
export function find<T>(error: unknown, kind: abstract new (...args: never[]) => T): T | undefined {
  for (const current of causes(error)) {
    if (current instanceof kind) return current;
  }
  return undefined;
}

const quoted = (list: string): string[] => [...list.matchAll(/`([^`]*)`/g)].map((m) => m[1] ?? "");
const names = (list: string): string => quoted(list).map((one) => `\`${one}\``).join(", ");

/** serde's name of an expected type, as people say it. */
function kindOf(expected: string): string {
  if (/^[fiu](8|16|32|64|128|size)$/.test(expected)) return expected.startsWith("f") ? "a number" : "a whole number";
  if (expected === "a boolean" || expected === "bool") return "true or false";
  if (/^(a )?(string|borrowed str)/.test(expected)) return "text";
  if (expected.startsWith("a sequence")) return "a list";
  if (/^(a )?map|^struct /.test(expected)) return "an object";
  return expected;
}

/** One serde complaint about the body, at `at` (a field path, or the body itself), in plain words. */
function bodyComplaint(at: string | undefined, said: string): string {
  const where = at === undefined ? "--data" : `\`${at}\` in --data`;
  let m = /^missing field `([^`]*)`$/.exec(said);
  if (m) return `${where} lacks the field \`${m[1]}\`, which this command needs`;
  // The path of an unknown field ends with the field itself: the complaint is about the object that holds it.
  const holder = (field: string): string => {
    const parent = at === undefined || at === field ? undefined : at.endsWith(`.${field}`) ? at.slice(0, -field.length - 1) : at;
    return parent === undefined ? "--data" : `\`${parent}\` in --data`;
  };
  m = /^unknown field `([^`]*)`, expected (?:one of )?(.*)$/.exec(said);
  if (m) return `${holder(m[1] ?? "")} has a field \`${m[1]}\` this command does not take; it takes ${names(m[2] ?? "")}`;
  m = /^unknown field `([^`]*)`, there are no fields$/.exec(said);
  if (m) return `${holder(m[1] ?? "")} has a field \`${m[1]}\`, and this command takes none`;
  m = /^unknown variant `([^`]*)`, expected (?:one of )?(.*)$/.exec(said);
  if (m) return `${where} is \`${m[1]}\`, which is not allowed; use one of ${names(m[2] ?? "")}`;
  m = /^invalid (?:type|value): (.*), expected (.*)$/.exec(said);
  if (m) return `${where} must be ${kindOf(m[2] ?? "")}, not ${m[1]}`;
  return `${where} does not fit this command: ${said}`;
}

/**
 * The server's rejection texts in plain words, for people at a terminal.
 * The API keeps the wording of the HTTP framework v0.2.5 used, and its answers and MCP's stay as the server wrote them.
 * Any other message is left as it is.
 */
export function plainMessage(message: string): string {
  let m = /^Failed to deserialize the JSON body into the target type: (.*?)(?: at line \d+ column \d+)?$/s.exec(message);
  if (m) {
    const said = m[1] ?? "";
    const at = /^([A-Za-z0-9_.[\]]+): (.*)$/s.exec(said);
    return at && !/^(missing|unknown|invalid) /.test(said) ? bodyComplaint(at[1], at[2] ?? "") : bodyComplaint(undefined, said);
  }
  m = /^Failed to parse the request body as JSON: (.*?)(?: at line \d+ column \d+)?$/s.exec(message);
  if (m) return `--data is not valid JSON: ${m[1]}`;
  m = /^Invalid URL: Cannot parse `([^`]*)` with value `([^`]*)`: UUID parsing failed.*$/s.exec(message);
  if (m) return `\`${m[2]}\` is not a valid ${m[1]}: it must be an id such as 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`;
  m = /^Invalid URL: Cannot parse `([^`]*)` with value `([^`]*)`: (.*)$/s.exec(message);
  if (m) return `\`${m[2]}\` is not a valid ${m[1]}: ${m[3]}`;
  m = /^Failed to deserialize query string: (.*)$/s.exec(message);
  if (m) {
    const said = m[1] ?? "";
    const at = /^([A-Za-z0-9_]+): (.*)$/s.exec(said);
    const where = at ? `the option --${at[1]}` : "an option";
    return `${where} does not fit this command: ${at ? at[2] : said}`;
  }
  return message;
}
