// Thin constructors for the core error variants raised by this module; they return core's `OmzError`.

import { type Actor, type ErrorBody, OmzError } from "../../core/index.ts";

export type { ErrorBody };
/** Core's error type, under the name the module's files use. */
export const ModuleError = OmzError;
export type ModuleError = OmzError;

/** `Error::BadRequest { code, message }`: 400. */
export function badRequest(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

/** `Error::Invalid { code, message, fields }`: 400 with `error.fields`. */
export function invalid(code: string, message: string, fields: Record<string, string>): OmzError {
  return OmzError.invalid(code, message, fields);
}

/** `Error::field(code, field, message)`. */
export function fieldError(code: string, field: string, message: string): OmzError {
  return OmzError.field(code, field, message);
}

/** `Error::Unauthorized`: 401. */
export function unauthorized(): OmzError {
  return OmzError.unauthorized();
}

/** `Error::Forbidden { permission }`: 403. */
export function forbidden(permission: string): OmzError {
  return OmzError.forbidden(permission);
}

/** `Error::NotFound { what }`: 404. */
export function notFound(what: string): OmzError {
  return OmzError.notFound(what);
}

/** `Error::Conflict { code, message }`: 409. */
export function conflict(code: string, message: string): OmzError {
  return OmzError.conflict(code, message);
}

/** `Error::NotReady`: 503. */
export function notReady(): OmzError {
  return OmzError.notReady();
}

/** `Error::Domain { status, code, message, hint }`. */
export function domain(status: number, code: string, message: string, hint: string): OmzError {
  return OmzError.domain(status, code, message, hint);
}

/** The status an error answers with, as the server's error handler renders it. */
export function errorStatus(error: unknown): number {
  return OmzError.from(error).status();
}

/** The JSON body an error answers with, as the server's error handler renders it. */
export function errorBody(error: unknown): ErrorBody {
  return OmzError.from(error).body();
}

/** `400 invalid_spec`: a spec, layout or plugin document is malformed; the message is `<path>: <reason>`. */
export function invalidSpec(path: string, reason: string): OmzError {
  return domain(
    400,
    "invalid_spec",
    `${path}: ${reason}`,
    "Fix the document at the path the message names, then send it again.",
  );
}

/**
 * `400 invalid_input`: a value does not fit its declared type. The message is `<path>: <reason>`,
 * and `error.fields` maps the path, with `lines[0].qty` written `lines.0.qty`, to the reason.
 */
export function invalidInput(path: string, reason: string): OmzError {
  return invalid("invalid_input", `${path}: ${reason}`, { [fieldName(path)]: reason });
}

/** `lines[0].qty` as `lines.0.qty`, the way `error.fields` names nested body fields. */
function fieldName(path: string): string {
  return path.replaceAll("[", ".").replaceAll("]", "");
}

/** `409 <code>`: a rule of the API refuses the write. */
export function refused(code: string, message: string): OmzError {
  return domain(
    409,
    code,
    message,
    "The API's rules refuse this write; the message names the rule. Nothing was written.",
  );
}

/** The caller's person id, or `401` for callers that are nobody (anonymous, setup). */
export function signedIn(actor: Actor): string {
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  return person;
}
