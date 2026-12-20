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

  /** `{status} {code}: {message}`, then `hint: {hint}` on a new line when there is one. */
  display(): string {
    const head = `${this.status} ${this.code}: ${this.message}`;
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
