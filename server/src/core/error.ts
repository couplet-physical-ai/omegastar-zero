import type { ContentfulStatusCode } from "hono/utils/http-status";

import { compareUtf8 } from "./json.ts";

/// The wire shape of every error response (contract/errors.md).
export interface ErrorBody {
  error: ErrorDetail;
}

export interface ErrorDetail {
  code: string;
  message: string;
  hint: string;
  /// Body field name to message, for a validation failure that names fields. Absent when empty.
  fields?: Record<string, string>;
}

export const HINT_RETRY = "Retry. If it keeps failing, check the server log.";
/// For a bundled service that does not answer yet, as for a minute after a reboot.
export const HINT_STARTING =
  "The service is still starting, as after a restart; retry in a few seconds.";
const HINT_REQUEST = "Check the request against the API reference.";

/// Which Rust `omz_core::Error` variant an [`OmzError`] is.
export type ErrorKind =
  | "bad_request"
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "not_ready"
  | "upstream"
  | "db"
  | "migrate"
  | "json"
  | "http_client"
  | "domain"
  | "internal";

/// `sqlx::Error::RowNotFound`: a query that had to return one row returned none.
export class RowNotFound extends Error {
  constructor() {
    super("no rows returned by a query that expected to return at least one row");
    this.name = "RowNotFound";
  }
}

/// `sqlx::Error::PoolTimedOut`: no connection became free in time.
export class PoolTimedOut extends Error {
  constructor() {
    super("pool timed out while waiting for an open connection");
    this.name = "PoolTimedOut";
  }
}

interface Answer {
  status: number;
  code: string;
  message: string;
  hint: string;
}

interface Init {
  code?: string;
  message?: string;
  fields?: Record<string, string>;
  permission?: string;
  what?: string;
  service?: string;
  status?: number;
  hint?: string;
  cause?: unknown;
}

/// A failure any handler can throw.
/// It answers with its HTTP status and the JSON body `{"error":{"code","message","hint"}}`,
/// plus `fields` for `invalid`, as described in `contract/errors.md`.
export class OmzError extends Error {
  readonly kind: ErrorKind;
  readonly code: string | undefined;
  readonly fields: Record<string, string> | undefined;
  readonly permission: string | undefined;
  readonly what: string | undefined;
  readonly service: string | undefined;
  readonly domainStatus: number | undefined;
  readonly hint: string | undefined;

  constructor(kind: ErrorKind, message: string, init: Init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "OmzError";
    this.kind = kind;
    this.code = init.code;
    this.fields = init.fields;
    this.permission = init.permission;
    this.what = init.what;
    this.service = init.service;
    this.domainStatus = init.status;
    this.hint = init.hint;
  }

  static badRequest(code: string, message: string): OmzError {
    return new OmzError("bad_request", message, { code });
  }

  /// A body that failed validation: status 400, and `error.fields` maps each field that failed to its message.
  static invalid(code: string, message: string, fields: Record<string, string>): OmzError {
    return new OmzError("invalid", message, { code, fields: sorted(fields) });
  }

  /// A validation failure about one body field, as `invalid`.
  static field(code: string, field: string, message: string): OmzError {
    return OmzError.invalid(code, message, { [field]: message });
  }

  static unauthorized(): OmzError {
    return new OmzError("unauthorized", "sign-in required");
  }

  static forbidden(permission: string): OmzError {
    return new OmzError("forbidden", `missing permission ${permission}`, { permission });
  }

  static notFound(what: string): OmzError {
    return new OmzError("not_found", `${what} not found`, { what });
  }

  static conflict(code: string, message: string): OmzError {
    return new OmzError("conflict", message, { code });
  }

  static notReady(): OmzError {
    return new OmzError("not_ready", "the server is not set up yet");
  }

  /// Bundled or outside service calls map connection refusal and timeout to status 503, code `service_starting`.
  /// Other failures map to status 502, code `upstream_error`.
  static upstream(service: string, cause: unknown): OmzError {
    return new OmzError("upstream", `${service} request failed`, { service, cause });
  }

  /// A database failure, `sqlx::Error` in Rust: a postgres.js error, [`RowNotFound`] or [`PoolTimedOut`].
  static db(cause: unknown): OmzError {
    return new OmzError("db", "database error", { cause });
  }

  static migrate(cause: unknown): OmzError {
    return new OmzError("migrate", "database migration failed", { cause });
  }

  static json(cause: unknown): OmzError {
    return new OmzError("json", "JSON encoding failed", { cause });
  }

  static httpClient(cause: unknown): OmzError {
    return new OmzError("http_client", "cannot build the HTTP client", { cause });
  }

  /// A module's own failure, with the status, code and hint chosen where it is raised.
  static domain(status: number, code: string, message: string, hint: string): OmzError {
    return new OmzError("domain", message, { status, code, hint });
  }

  /// Anything thrown that is not an `OmzError`: database errors keep their Rust mapping,
  /// the rest answer 500 `internal_error`.
  static from(error: unknown): OmzError {
    if (error instanceof OmzError) return error;
    if (isDbError(error)) return OmzError.db(error);
    if (error instanceof Error && error.name === "MigrateError") return OmzError.migrate(error);
    return new OmzError("internal", "internal error", { cause: error });
  }

  status(): number {
    return this.answer().status;
  }

  body(): ErrorBody {
    const answer = this.answer();
    const detail: ErrorDetail = { code: answer.code, message: answer.message, hint: answer.hint };
    if (this.kind === "invalid" && this.fields && Object.keys(this.fields).length > 0) {
      detail.fields = { ...this.fields };
    }
    return { error: detail };
  }

  /// The JSON response, as `IntoResponse for Error` in Rust.
  /// `content-type: application/json` exactly, as axum's `Json` (Bun's `Response.json` adds `;charset=utf-8`).
  toResponse(): Response {
    return new Response(JSON.stringify(this.body()), {
      status: this.status(),
      headers: { "content-type": "application/json" },
    });
  }

  private answer(): Answer {
    const own = (status: number, code: string, hint: string): Answer => ({
      status,
      code,
      message: this.message,
      hint,
    });
    switch (this.kind) {
      case "bad_request":
        return own(400, this.code ?? "bad_request", HINT_REQUEST);
      case "invalid":
        return own(
          400,
          this.code ?? "invalid_body",
          "Fix the fields named in error.fields and send the request again.",
        );
      case "unauthorized":
        return own(401, "unauthorized", "Sign in, or send an API key as Authorization: Bearer.");
      case "forbidden":
        return own(403, "forbidden", "Ask an admin for the permission named in the message.");
      case "not_found":
        return own(404, "not_found", "Check the id or path.");
      case "conflict":
        return own(409, this.code ?? "conflict", "Reload the resource and try again.");
      case "not_ready":
        return own(503, "not_ready", "Finish setup in the app, then retry.");
      case "upstream":
        return isConnectOrTimeout(this.cause)
          ? own(503, "service_starting", HINT_STARTING)
          : own(502, "upstream_error", HINT_RETRY);
      case "db":
        return dbAnswer(this.cause);
      case "migrate":
        return own(500, "migration_failed", "Check the server log for the failing migration.");
      case "json":
      case "http_client":
      case "internal":
        return own(500, "internal_error", HINT_RETRY);
      case "domain":
        return own(this.domainStatus ?? 500, this.code ?? "internal_error", this.hint ?? HINT_RETRY);
    }
  }
}

function sorted(fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(fields).toSorted(compareUtf8)) {
    const value = fields[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export { compareUtf8 };

/// The SQLSTATE of a postgres.js error, if it is one.
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === "PostgresError" && typeof code === "string" ? code : undefined;
}

function isDbError(error: unknown): boolean {
  if (error instanceof RowNotFound || error instanceof PoolTimedOut) return true;
  // A failed outbound HTTP call is no database error, whatever its socket code.
  if (isHttpError(error)) return false;
  if (sqlState(error) !== undefined) return true;
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  // postgres.js connection failures (CONNECT_TIMEOUT, CONNECTION_CLOSED, ...) and socket errors.
  return (
    typeof code === "string" &&
    (code.startsWith("CONNECT") ||
      code.startsWith("CONNECTION_") ||
      code === "ECONNREFUSED" ||
      code === "SASL_SIGNATURE_MISMATCH" ||
      code === "AUTH_TYPE_NOT_IMPLEMENTED" ||
      code === "MAX_PARAMETERS_EXCEEDED" ||
      code === "UNSAFE_TRANSACTION" ||
      code === "NOT_TAGGED_CALL")
  );
}

function dbAnswer(source: unknown): Answer {
  const state = sqlState(source);
  if (source instanceof RowNotFound) {
    return { status: 404, code: "not_found", message: "record not found", hint: "Check the id or path." };
  }
  if (source instanceof PoolTimedOut) {
    return { status: 503, code: "db_busy", message: "the database is busy", hint: "Retry in a few seconds." };
  }
  if (state === "55P03") {
    return {
      status: 503,
      code: "db_busy",
      message: "the database is busy: a row this request needs stayed locked",
      hint: "Retry after Retry-After seconds; nothing was changed.",
    };
  }
  if (state === "23505") {
    return {
      status: 409,
      code: "already_exists",
      message: "a record with this key already exists",
      hint: "Use another name or id, or update the existing record.",
    };
  }
  if (state === "23503") {
    return {
      status: 422,
      code: "invalid_reference",
      message: "a referenced record does not exist",
      hint: "Check the ids this request refers to.",
    };
  }
  return { status: 500, code: "database_error", message: "database error", hint: HINT_RETRY };
}

const CONNECT_CODES = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "FailedToOpenSocket",
  "ENOTFOUND",
  "EAI_AGAIN",
  "DNSException",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ConnectionTimeout",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/// Marks connection-setup failures from DNS, TCP, proxy tunnels, TLS handshakes, or certificate checks.
/// Pinned-certificate mismatches also count.
/// The marker identifies hyper-util connector errors for which reqwest's `is_connect()` is true.
const CONNECT_PHASE = Symbol.for("omz.http.connectPhase");

/// Marks an error the HTTP client threw.
const HTTP_CLIENT = Symbol.for("omz.http.client");

/// Marks `error` as a connect-phase failure for [`isConnectOrTimeout`] and returns it.
export function markConnectError<E extends Error>(error: E): E {
  Object.defineProperty(error, CONNECT_PHASE, { value: true, enumerable: false, configurable: true });
  return error;
}

/// Marks `error` as a failure of an outbound HTTP call, which `OmzError.from` never takes for a database error.
export function markHttpError<E>(error: E): E {
  if (typeof error === "object" && error !== null && !Object.isFrozen(error)) {
    Object.defineProperty(error, HTTP_CLIENT, { value: true, enumerable: false, configurable: true });
  }
  return error;
}

function isHttpError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return Reflect.get(error, HTTP_CLIENT) === true || Reflect.get(error, CONNECT_PHASE) === true;
}

/// reqwest's `is_connect() || is_timeout()`: the service did not answer at all. A reset after the connection
/// was made (an unmarked `ECONNRESET`) is neither, as in reqwest.
/// An `AbortError` counts only through its cause: a `TimeoutError` (node:http wraps `AbortSignal.timeout`'s reason
/// so) or a connect error. An abort by the caller's own signal is neither (see [`isCallerAbort`]).
export function isConnectOrTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (Reflect.get(error, CONNECT_PHASE) === true) return true;
  const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (name === "TimeoutError") return true;
  if (typeof code === "string" && CONNECT_CODES.has(code)) return true;
  return cause !== undefined && cause !== error && isConnectOrTimeout(cause);
}

/// Whether a failure is the caller going away: `signal`, the handler's own (`c.req.raw.signal`), aborted,
/// or `error` is an `AbortError` that is no timeout or connect failure. Bun aborts a request's signal
/// with "The connection was closed." when its client leaves. axum dropped the handler future then, so v0.2.5 answered
/// nobody and logged nothing: a handler skips its log for it.
export function isCallerAbort(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted === true) return true;
  if (typeof error !== "object" || error === null) return false;
  return (error as { name?: unknown }).name === "AbortError" && !isConnectOrTimeout(error);
}

/// Status codes Hono accepts for `c.json`.
export type Status = ContentfulStatusCode;
