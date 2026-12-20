import {
  debugStr,
  VERSION,
} from "../../core/index.ts";
//! Updates without the installer.
//! The server and `omzero self-update` find the latest release and check its archive against `SHA256SUMS`.
//! The server unpacks it next to the running release and switches to it.
//!
//! A server keeps each release in a versioned directory, `<root>/versions/<version>+<id>/`, with `<root>/current`
//! pointing at the one that runs and `<root>/previous` at the one before.
//! The executable on the `PATH`, the progress view and the web app are links through `current`.
//! One rename moves all three (`layout`).
//!
//! The daemon cannot restart itself and then check on the result.
//! So a one-shot systemd unit, `<unit>-update.service`, switches and restarts the daemon.
//! It waits for the new version, and rolls back when that version does not answer (`finish`).
//! Both share a job file (`job`).


/// The response header that carries the server's version on every answer, so clients notice an update.
export const VERSION_HEADER = "x-omz-version";

/// The version of this build.
export const CURRENT: string = VERSION;

/// What can go wrong while finding, downloading, unpacking or switching to a release.
/// `source` is the cause: an OS error (`io::Error`), an HTTP failure, a JSON error or a URL parse error.
/// Causes nest through `Error.cause`, the way Rust's `Error::source()` chains them.
export type UpdateErrorVariant =
  | { kind: "Http"; url: string; source: unknown }
  | { kind: "Status"; url: string; status: number }
  | { kind: "Missing"; url: string }
  | { kind: "Json"; what: string; source: unknown }
  | { kind: "Io"; path: string; source: unknown }
  /// `source` is `undefined` for a file URL that has no local path (Rust `None`).
  | { kind: "Url"; url: string; source: unknown }
  | { kind: "NoAsset"; version: string; name: string }
  | { kind: "NoSum"; name: string }
  | { kind: "Checksum"; name: string; expected: string; got: string }
  | { kind: "Archive"; name: string; why: string }
  | { kind: "NoVersion"; url: string }
  | { kind: "Version"; text: string }
  | { kind: "NoJob"; path: string }
  | { kind: "Command"; command: string; output: string }
  | { kind: "WrongBinary"; said: string; expected: string }
  | { kind: "Target"; os: string; arch: string };

/// Rust's `{:?}` of a `str` (core's).
export { debugStr };

function display(variant: UpdateErrorVariant): string {
  switch (variant.kind) {
    case "Http":
      return `cannot reach ${variant.url}`;
    case "Status":
      return `${variant.url} answered HTTP ${variant.status}`;
    case "Missing":
      return `${variant.url} is not there`;
    case "Json":
      return `${variant.what} is not valid JSON`;
    case "Io":
      return variant.path;
    case "Url":
      return `${variant.url} is not a valid address`;
    case "NoAsset":
      return `the release ${variant.version} has no ${variant.name}`;
    case "NoSum":
      return `SHA256SUMS has no line for ${variant.name}`;
    case "Checksum":
      return `checksum mismatch for ${variant.name}: expected ${variant.expected}, got ${variant.got}`;
    case "Archive":
      return `${variant.name} is not a release archive: ${variant.why}`;
    case "NoVersion":
      return `the release at ${variant.url} names no version: it has neither update.json nor latest.json`;
    case "Version":
      return `${debugStr(variant.text)} is not a version like 1.2.3`;
    case "NoJob":
      return `there is no update job at ${variant.path}`;
    case "Command":
      return `\`${variant.command}\` failed: ${variant.output}`;
    case "WrongBinary":
      return `the new omzero says ${debugStr(variant.said)}, not omzero ${variant.expected}`;
    case "Target":
      return `this build runs on ${variant.os} ${variant.arch}, which has no release archive`;
  }
}

/// The text of one cause: its message.
export function causeText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/// The next cause after `cause` (Rust `Error::source()`): an `UpdateError`'s source, or `Error.cause`.
export function causeOf(cause: unknown): unknown {
  if (cause instanceof UpdateError) {
    return cause.source;
  }
  if (cause instanceof Error && "cause" in cause) {
    return cause.cause;
  }
  return undefined;
}

export class UpdateError extends Error {
  readonly variant: UpdateErrorVariant;

  constructor(variant: UpdateErrorVariant) {
    super(display(variant));
    this.name = "UpdateError";
    this.variant = variant;
  }

  get kind(): UpdateErrorVariant["kind"] {
    return this.variant.kind;
  }

  /// The `#[source]` of the variant, if it has one.
  get source(): unknown {
    switch (this.variant.kind) {
      case "Http":
      case "Json":
      case "Io":
      case "Url":
        return this.variant.source;
      default:
        return undefined;
    }
  }

  /// The error and its causes on one line, for people and the audit log.
  chain(): string {
    let text = this.message;
    let source = this.source;
    let depth = 0;
    while (source !== undefined && source !== null && depth < 64) {
      text = `${text}: ${causeText(source)}`;
      source = causeOf(source);
      depth += 1;
    }
    return text;
  }

  /// Wraps an I/O failure on `path`.
  static io(path: string): (source: unknown) => UpdateError {
    return (source) => new UpdateError({ kind: "Io", path, source });
  }

  /// Passes an `UpdateError` through; the enum has no `#[from]` conversions, so anything else is rethrown.
  static from(error: unknown): UpdateError {
    if (error instanceof UpdateError) {
      return error;
    }
    throw error;
  }
}
