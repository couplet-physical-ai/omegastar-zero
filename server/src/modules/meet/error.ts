import { OmzError } from "../../core/index.ts";
import { RuntimeError } from "../../lib/runtime/index.ts";
import { SetupError } from "../setup/index.ts";
import { TokenError } from "./token.ts";

const HINT_DOMAIN =
  "Meetings need a domain: set one with `omzero server domain set <domain>`, then run `omzero meet enable`.";
const HINT_RUNTIME = "Read `omzero meet status` and the container logs with `omzero services logs meet`.";
const HINT_INTERNAL = "Retry. If it keeps failing, check the server log.";

/** The variants of the Rust `MeetError`; tuple variants carry their value as `source`. */
export type MeetErrorVariant =
  | { kind: "File"; path: string; source: unknown }
  | { kind: "Json"; path: string; source: unknown }
  | { kind: "Random"; source: unknown }
  | { kind: "Token"; source: TokenError }
  | { kind: "NoDomain" }
  | { kind: "NoSetup" }
  | { kind: "Runtime"; source: RuntimeError }
  | { kind: "Setup"; source: SetupError }
  | { kind: "Core"; source: OmzError };

function display(variant: MeetErrorVariant): string {
  switch (variant.kind) {
    case "File":
      return `cannot read or write ${variant.path}`;
    case "Json":
      return `invalid JSON in ${variant.path}`;
    case "Random":
      return "cannot create the random secrets";
    case "Token":
      return "cannot sign the room token";
    case "NoDomain":
      return "the server has no domain, and meetings need one";
    case "NoSetup":
      return "the server setup is not running";
    case "Runtime":
      return "the meeting service did not start";
    case "Setup":
    case "Core":
      // `#[error(transparent)]`
      return variant.source.message;
  }
}

/** An error that prints its own sources (`chain()`), so the walk stops there. */
function hasChain(value: unknown): value is { chain(): string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { chain?: unknown }).chain === "function"
  );
}

/** The `#[source]` of an error: a `source` property (the runtime's and setup's errors), else `cause`. */
function sourceOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { source, cause } = value as { source?: unknown; cause?: unknown };
  return source !== undefined ? source : cause;
}

/** One source in the chain: the error's own message (node's text for OS errors). */
function textOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** `text: source: source…` as Rust's error chain prints. */
function withSources(text: string, first: unknown): string {
  let out = text;
  let source = first;
  const seen = new Set<unknown>();
  while (source !== undefined && source !== null && !seen.has(source)) {
    seen.add(source);
    if (hasChain(source)) {
      return `${out}: ${source.chain()}`;
    }
    out = `${out}: ${textOf(source)}`;
    source = sourceOf(source);
  }
  return out;
}

/** Why a meetings step failed. */
export class MeetError extends Error {
  readonly variant: MeetErrorVariant;

  constructor(variant: MeetErrorVariant) {
    super(display(variant));
    this.name = "MeetError";
    this.variant = variant;
  }

  get kind(): MeetErrorVariant["kind"] {
    return this.variant.kind;
  }

  /** The Rust `#[source]`: for a transparent variant, the source of what it wraps. */
  get source(): unknown {
    switch (this.variant.kind) {
      case "NoDomain":
      case "NoSetup":
        return undefined;
      case "Setup":
      case "Core":
        return sourceOf(this.variant.source);
      default:
        return this.variant.source;
    }
  }

  static file(path: string, source: unknown): MeetError {
    return new MeetError({ kind: "File", path, source });
  }

  static json(path: string, source: unknown): MeetError {
    return new MeetError({ kind: "Json", path, source });
  }

  static random(source: unknown): MeetError {
    return new MeetError({ kind: "Random", source });
  }

  static token(source: TokenError): MeetError {
    return new MeetError({ kind: "Token", source });
  }

  static noDomain(): MeetError {
    return new MeetError({ kind: "NoDomain" });
  }

  static noSetup(): MeetError {
    return new MeetError({ kind: "NoSetup" });
  }

  static runtime(source: RuntimeError): MeetError {
    return new MeetError({ kind: "Runtime", source });
  }

  static setup(source: SetupError): MeetError {
    return new MeetError({ kind: "Setup", source });
  }

  static core(source: OmzError): MeetError {
    return new MeetError({ kind: "Core", source });
  }

  /**
   * What Rust's `?` made of an error in a function returning `MeetError`: a `MeetError` passes through,
   * the `#[from]` types are wrapped, and anything else becomes a core error.
   */
  static from(error: unknown): MeetError {
    if (error instanceof MeetError) return error;
    if (error instanceof TokenError) return MeetError.token(error);
    if (error instanceof RuntimeError) return MeetError.runtime(error);
    if (error instanceof SetupError) return MeetError.setup(error);
    return MeetError.core(OmzError.from(error));
  }

  /** The message with every source. */
  chain(): string {
    switch (this.variant.kind) {
      case "Setup":
      case "Core": {
        const inner = this.variant.source;
        return hasChain(inner) ? inner.chain() : withSources(inner.message, sourceOf(inner));
      }
      default:
        return withSources(this.message, this.source);
    }
  }

  /** `impl From<MeetError> for omz_core::Error`. */
  toOmzError(): OmzError {
    const variant = this.variant;
    let status: number;
    let code: string;
    let hint: string;
    switch (variant.kind) {
      case "Core":
        return variant.source;
      case "Setup":
        // `impl From<SetupError> for Error` of the setup module.
        return variant.source.toOmzError();
      case "NoDomain":
        [status, code, hint] = [409, "no_domain", HINT_DOMAIN];
        break;
      case "NoSetup":
        [status, code, hint] = [503, "not_ready", HINT_INTERNAL];
        break;
      case "Runtime":
        [status, code, hint] = [502, "meet_runtime", HINT_RUNTIME];
        break;
      case "File":
      case "Json":
      case "Random":
      case "Token":
        [status, code, hint] = [500, "meet_internal", HINT_INTERNAL];
        break;
    }
    return OmzError.domain(status, code, this.chain(), hint);
  }

  /** `impl From<MeetError> for SetupError`. */
  toSetupError(): SetupError {
    const variant = this.variant;
    switch (variant.kind) {
      case "Setup":
        return variant.source;
      case "Runtime":
        return new SetupError({ kind: "Runtime", source: variant.source });
      case "Core":
        return new SetupError({ kind: "Core", source: variant.source });
      default:
        return new SetupError({ kind: "Core", source: this.toOmzError() });
    }
  }
}

/** What a handler's `?` made of a thrown error: `MeetError` and `SetupError` become core errors. */
export function toCore(error: unknown): unknown {
  if (error instanceof MeetError) return error.toOmzError();
  if (error instanceof SetupError) return error.toOmzError();
  return error;
}
