//! A failure of a setup step, of the files setup keeps, or of the TLS setup (port of `error.rs`).

import { OmzError } from "../../core/index.ts";
import { RuntimeError } from "../../lib/runtime/error.ts";
import type { StepId } from "./state.ts";

/// `rcgen::Error`: a failure to generate a self-signed certificate. `SetupError.from` wraps it as `Certificate`.
export class CertificateError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CertificateError";
  }
}

/// `rustls::Error`: the certificate and key do not make a TLS configuration. `SetupError.from` wraps it as `Tls`.
export class TlsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TlsError";
  }
}

/// `tokio::time::error::Elapsed`.
export class Elapsed extends Error {
  constructor() {
    super("deadline has elapsed");
    this.name = "Elapsed";
  }
}

/// One `SetupError` variant: `kind` is the Rust variant name, tuple variants carry their value as `source`.
export type SetupErrorVariant =
  | { kind: "File"; path: string; source: unknown }
  | { kind: "Toml"; path: string; source: unknown }
  | { kind: "Json"; path: string; source: unknown }
  | { kind: "Spawn"; command: string; source: unknown }
  | { kind: "Command"; command: string; output: string }
  | { kind: "Timeout"; command: string; seconds: number }
  | { kind: "NotRoot" }
  | { kind: "Unhealthy"; service: string; seconds: number; logs: string }
  /// `source` is the `url::ParseError` (database.ts's `UrlParseError`).
  | { kind: "DatabaseUrlSyntax"; source: unknown }
  | { kind: "DatabaseUrl"; reason: string }
  /// `source` is the postgres.js or Bun error.
  | { kind: "DatabaseConnect"; source: unknown }
  | { kind: "DatabaseTimeout"; seconds: number; source: unknown }
  | { kind: "DatabaseCheck"; code: string; message: string }
  | { kind: "Random"; source: unknown }
  | { kind: "Certificate"; source: unknown }
  | { kind: "Pem"; path: string; source: unknown }
  | { kind: "NoCertificate"; path: string }
  | { kind: "Tls"; source: unknown }
  | { kind: "PinnedConfigured" }
  | { kind: "WrongStep"; step: StepId }
  | { kind: "Invalid"; code: string; message: string }
  /// A refused value of the request body field `field`; it answers with `error.fields`.
  | { kind: "Field"; code: string; field: string; message: string }
  | { kind: "Runtime"; source: RuntimeError }
  | { kind: "Core"; source: OmzError };

export type SetupErrorKind = SetupErrorVariant["kind"];

/// A step's name as people know it from the setup screens (`sso` → `sign-in`).
function stepName(step: StepId): string {
  switch (step) {
    case "images":
      return "image download";
    case "database":
      return "database";
    case "keycloak":
      return "Keycloak";
    case "vaultwarden":
      return "Vaultwarden";
    case "zulip":
      return "Zulip";
    case "identity":
      return "accounts";
    case "passwords":
      return "Passwords";
    case "chat":
      return "Chat";
    case "domain":
      return "domain";
    case "sso":
      return "sign-in";
    case "admin":
      return "first admin";
  }
}

function display(variant: SetupErrorVariant): string {
  switch (variant.kind) {
    case "File":
      return `cannot read or write ${variant.path}`;
    case "Toml":
      return `invalid ${variant.path}`;
    case "Json":
      return `invalid JSON in ${variant.path}`;
    case "Spawn":
      return `cannot run \`${variant.command}\``;
    case "Command":
      return `\`${variant.command}\` failed: ${variant.output}`;
    case "Timeout":
      return `\`${variant.command}\` did not finish within ${variant.seconds} s`;
    case "NotRoot":
      return "the server must run as root to manage the service containers";
    case "Unhealthy":
      return `${variant.service} did not become healthy within ${variant.seconds} s${variant.logs}`;
    case "DatabaseUrlSyntax":
      return "invalid database URL";
    case "DatabaseUrl":
      return `invalid database URL: ${variant.reason}`;
    case "DatabaseConnect":
      return "cannot connect to the database";
    case "DatabaseTimeout":
      return `the database did not answer within ${variant.seconds} s`;
    case "DatabaseCheck":
      return variant.message;
    case "Random":
      return "cannot create the random secrets";
    case "Certificate":
      return "cannot generate a self-signed certificate";
    case "Pem":
      return `cannot read PEM from ${variant.path}`;
    case "NoCertificate":
      return `${variant.path} holds no certificate`;
    case "Tls":
      return "the certificate and key do not make a TLS configuration";
    case "PinnedConfigured":
      return "the pinned certificate is tls_cert in server.toml, so the server does not replace it";
    case "WrongStep":
      return `the ${stepName(variant.step)} step cannot run now`;
    case "Invalid":
    case "Field":
      return variant.message;
    case "Runtime":
    case "Core":
      // `#[error(transparent)]`
      return variant.source.message;
  }
}

/// The `source()` of an error in the chain, as Rust's `Error::source` gives it.
function sourceOf(error: unknown): unknown {
  if (error instanceof SetupError) {
    const variant = error.variant;
    switch (variant.kind) {
      case "Runtime":
        // Transparent: the source of the wrapped error.
        return variant.source.source;
      case "Core":
        return variant.source.cause;
      default:
        return "source" in variant ? variant.source : undefined;
    }
  }
  if (error instanceof RuntimeError) return error.source;
  if (typeof error === "object" && error !== null) {
    const own = (error as { source?: unknown }).source;
    if (own !== undefined && own !== error) return own;
    if (error instanceof Error && error.cause !== undefined && error.cause !== error) return error.cause;
  }
  return undefined;
}

/// How one error of the chain prints: its message.
function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DATABASE_URL_HINT = "Use postgres://user:password@host:5432/database.";
const DATABASE_UNREACHABLE_HINT =
  "Check the host, port, user and password, and that the database accepts connections from this server.";
const DATABASE_CHECK_HINT = "Use a role that owns the database, on PostgreSQL 14 or newer.";
/// What [`invalidHint`] says when it has nothing for a person to do differently.
const API_REFERENCE_HINT = "Check the request against the API reference.";

/// What to do about a refused field, by its code, when its message does not say it already.
function fieldAdvice(code: string): string | undefined {
  switch (code) {
    case "invalid_database_url":
      return DATABASE_URL_HINT;
    case "database_unreachable":
      return DATABASE_UNREACHABLE_HINT;
    case "invalid_certificate":
    case "certificate_expired":
    case "invalid_hostname":
      return invalidHint(code);
    default:
      return code.startsWith("database_") ? DATABASE_CHECK_HINT : undefined;
  }
}

/// A field's message followed by what to do about it, so a form shows the advice under the field.
/// An `OmzError.invalid` answer's own hint only points API callers at `error.fields`.
function withAdvice(message: string, advice: string | undefined): string {
  if (advice === undefined || advice === API_REFERENCE_HINT) {
    return message;
  }
  const trimmed = message.trimEnd();
  if (trimmed.endsWith(".") || trimmed.endsWith("!") || trimmed.endsWith("?")) {
    return `${trimmed} ${advice}`;
  }
  return `${trimmed}. ${advice}`;
}

/// What to do about a refused request, by its code.
function invalidHint(code: string): string {
  switch (code) {
    case "invalid_certificate":
      return "Send the PEM certificate chain, leaf first, and the PEM private key that belongs to it.";
    case "certificate_expired":
      return "Upload a certificate that is valid now.";
    case "invalid_domain":
      return "Use a DNS name such as work.example.com.";
    case "domain_required":
      return "Set the domain first with server.domain.set.";
    case "invalid_google_client":
      return "Copy the client ID and secret of a Web application OAuth client from the Google Cloud console.";
    case "invalid_hostname":
      return "Use one DNS label as the prefix, and host:port as the upstream.";
    default:
      return API_REFERENCE_HINT;
  }
}

/// A failure of a setup step, of the files setup keeps, or of the TLS setup.
export class SetupError extends Error {
  readonly variant: SetupErrorVariant;

  constructor(variant: SetupErrorVariant) {
    super(display(variant));
    this.name = "SetupError";
    this.variant = variant;
  }

  get kind(): SetupErrorKind {
    return this.variant.kind;
  }

  /// The source error, as Rust's `Error::source`.
  get source(): unknown {
    return sourceOf(this);
  }

  /// Passes a `SetupError` through and wraps what Rust's `#[from]` converted: `RuntimeError` → `Runtime`,
  /// `OmzError` → `Core`, `CertificateError` (rcgen) → `Certificate`, `TlsError` (rustls) → `Tls`.
  /// Anything else becomes `Core` with `OmzError.from` (a database error keeps its mapping, the rest is internal).
  static from(error: unknown): SetupError {
    if (error instanceof SetupError) return error;
    if (error instanceof RuntimeError) return new SetupError({ kind: "Runtime", source: error });
    if (error instanceof OmzError) return new SetupError({ kind: "Core", source: error });
    if (error instanceof CertificateError) return new SetupError({ kind: "Certificate", source: error });
    if (error instanceof TlsError) return new SetupError({ kind: "Tls", source: error });
    return new SetupError({ kind: "Core", source: OmzError.from(error) });
  }

  /// The message with every source, for step details and logs.
  chain(): string {
    let text = this.message;
    let source = sourceOf(this);
    while (source !== undefined && source !== null) {
      text = `${text}: ${textOf(source)}`;
      source = sourceOf(source);
    }
    return text;
  }

  /// The message with every source, then what to do about it when there is advice: a failed step's detail,
  /// which the setup screens show beside the step.
  advised(): string {
    const code = this.adviceCode();
    if (code === undefined) return this.chain();
    return withAdvice(this.chain(), fieldAdvice(code));
  }

  private adviceCode(): string | undefined {
    const variant = this.variant;
    switch (variant.kind) {
      case "DatabaseUrl":
      case "DatabaseUrlSyntax":
        return "invalid_database_url";
      case "DatabaseConnect":
      case "DatabaseTimeout":
        return "database_unreachable";
      case "DatabaseCheck":
      case "Invalid":
      case "Field":
        return variant.code;
      default:
        return undefined;
    }
  }

  /// A refused value or a database URL that does not work, as a failure of the request body field `field`.
  onField(field: string): SetupError {
    const variant = this.variant;
    let code: string;
    switch (variant.kind) {
      case "Invalid":
      case "DatabaseCheck":
        code = variant.code;
        break;
      case "DatabaseUrl":
      case "DatabaseUrlSyntax":
        code = "invalid_database_url";
        break;
      case "DatabaseConnect":
      case "DatabaseTimeout":
        code = "database_unreachable";
        break;
      default:
        return this;
    }
    return new SetupError({ kind: "Field", code, field, message: this.chain() });
  }

  /// `impl From<SetupError> for omz_core::Error`: the status, code, hint and fields the API answers with.
  toOmzError(): OmzError {
    const variant = this.variant;
    if (variant.kind === "Core") return variant.source;
    if (variant.kind === "Field") {
      return OmzError.field(variant.code, variant.field, withAdvice(variant.message, fieldAdvice(variant.code)));
    }
    const domain = (status: number, code: string, hint: string) => OmzError.domain(status, code, this.chain(), hint);
    switch (variant.kind) {
      case "DatabaseUrl":
      case "DatabaseUrlSyntax":
        return domain(400, "invalid_database_url", DATABASE_URL_HINT);
      case "DatabaseConnect":
      case "DatabaseTimeout":
        return domain(400, "database_unreachable", DATABASE_UNREACHABLE_HINT);
      case "DatabaseCheck":
        return domain(400, variant.code, DATABASE_CHECK_HINT);
      case "WrongStep":
        return domain(
          409,
          "setup_step_not_expected",
          "Setup waits for another step first. `omzero setup status --wait` shows which one.",
        );
      case "Invalid":
        return domain(400, variant.code, invalidHint(variant.code));
      case "PinnedConfigured":
        return domain(
          409,
          "pinned_certificate_configured",
          "Replace the files tls_cert and tls_key name, then restart the server.",
        );
      default:
        return domain(500, "setup_failed", "Check the server log with `journalctl -u omegastar-zero`, then retry the step.");
    }
  }

  /// Same as [`toOmzError`].
  intoError(): OmzError {
    return this.toOmzError();
  }
}

/// `omz_core::Error::from(error)` for anything a setup handler throws: a `SetupError` maps as Rust's
/// `From<SetupError> for Error`, anything else as `OmzError.from`.
export function intoError(error: unknown): OmzError {
  return error instanceof SetupError ? error.toOmzError() : OmzError.from(error);
}
