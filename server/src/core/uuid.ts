//! UUID text parsing on `uuidv7`'s `UUID.parse`, which takes the same four forms as the `uuid` crate's
//! `Uuid::parse_str`: simple, hyphenated, braced and `urn:uuid:` (any case). The error text is the library's.

import { UUID } from "uuidv7";

/// Why a text is not a UUID: the library's error.
export type UuidError = Error;

/// `Uuid::parse_str`: the hyphenated lower-case form, or the error.
export function parseUuid(input: string): string | UuidError {
  try {
    return UUID.parse(input).toString();
  } catch (error) {
    return error as UuidError;
  }
}

/// The error's text (`could not parse UUID string`).
export function describeUuidError(error: UuidError): string {
  return error.message;
}

/// The error text `parseUuid(input)` gives, or `undefined` when `input` is a UUID.
export function uuidErrorText(input: string): string | undefined {
  const parsed = parseUuid(input);
  return typeof parsed === "string" ? undefined : describeUuidError(parsed);
}
