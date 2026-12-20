// Validates service metadata and proxy paths.

import { logger, OmzError } from "../../core/index.ts";
import type { ConnectionInput } from "./types.ts";

const log = logger("omz_connections::validation");

/// Rejects a catalogue entry whose name, slug, description, base URL or sign-in settings are unusable.
/// Throws the `invalid_*` field error of the first check that fails.
export function validateConnection(input: ConnectionInput): void {
  validateNameAndSlug(input);
  validateDescription(input.description);
  validateBaseUrl(input.base_url);
  validateAuth(input);
}

function validateNameAndSlug(input: ConnectionInput): void {
  if (input.name.trim() === "" || utf8Length(input.name) > 200) {
    throw OmzError.field("invalid_name", "name", "Use 1 to 200 characters");
  }
  if (input.slug === "" || utf8Length(input.slug) > 68 || !/^[a-z0-9-]*$/.test(input.slug)) {
    throw OmzError.field("invalid_slug", "slug", "Use 1 to 68 lowercase letters, digits and hyphens");
  }
}

function validateDescription(description: string): void {
  if (utf8Length(description) > 4000) {
    throw OmzError.field("invalid_description", "description", "Use at most 4000 characters");
  }
}

function validateBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    log.debug("invalid connection base URL", { error: String(error) });
    throw badUrl();
  }
  if (
    !(url.protocol === "http:" || url.protocol === "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    hasQuery(url) ||
    hasFragment(url)
  ) {
    throw badUrl();
  }
}

/// rust-url's `query().is_some()`: also true for an empty query (`https://x/?`), which `URL.search` hides.
function hasQuery(url: URL): boolean {
  const href = url.href;
  const hash = href.indexOf("#");
  return (hash === -1 ? href : href.slice(0, hash)).includes("?");
}

/// rust-url's `fragment().is_some()`: also true for an empty fragment (`https://x/#`).
function hasFragment(url: URL): boolean {
  return url.href.includes("#");
}

function validateAuth(input: ConnectionInput): void {
  const kind = input.auth_kind;
  const parameter = input.auth_parameter ?? null;
  if (kind === "header" && parameter !== null) {
    if (!isHeaderName(parameter)) {
      log.debug("invalid connection authentication header", { error: "InvalidHeaderName" });
      throw badParameter("Use a valid HTTP header name");
    }
    return;
  }
  if (kind === "query" && parameter !== null && parameter.trim() !== "") return;
  if (kind === "header" || kind === "query") {
    throw badParameter("Header and query sign-in need the header or parameter name");
  }
  if (parameter === null) return;
  throw badParameter("Only header and query sign-in take a parameter name");
}

/// `invalid_path`: a proxy path that is not relative to the upstream base URL.
export function invalidPath(): OmzError {
  return OmzError.domain(400, "invalid_path", "proxy path is invalid", "Use a path relative to the upstream base URL.");
}

function badUrl(): OmzError {
  return OmzError.field(
    "invalid_base_url",
    "base_url",
    "Use an http or https URL without credentials, query or fragment",
  );
}

function badParameter(message: string): OmzError {
  return OmzError.field("invalid_auth_parameter", "auth_parameter", message);
}

/// RFC 9110 token characters accepted by `http::HeaderName` and `http::Method`.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/// `http::HeaderName::from_bytes(name).is_ok()`: 1 to 65535 token characters.
export function isHeaderName(name: string): boolean {
  return name.length <= 0xffff && TOKEN.test(name);
}

/// `http::Method::from_bytes(method).is_ok()`: one or more token characters.
export function isMethod(method: string): boolean {
  return TOKEN.test(method);
}

/// Rust's `str::len`: the length in UTF-8 bytes.
export function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
