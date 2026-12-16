// The Connections forms' field rules. They mirror the server, which stays the source of truth:
// `crates/omz-connections/src/validation.rs` (`validate_connection`: `validate_name_and_slug`, `validate_description`,
// `validate_base_url`, `validate_auth`) and `crates/omz-connections/src/api.rs` (`create_request`'s reason check,
// `set_secret`). The server counts bytes (`str::len`), so the limits here do too. `rules.test.ts` reads those files
// and fails when a limit here drifts from them.
import type { FormRules } from "../../ui";
import type { AccessLevel } from "./state";

export const MAX_NAME_BYTES = 200;
export const MAX_SLUG_BYTES = 68;
export const MAX_DESCRIPTION_BYTES = 4000;
export const MAX_REASON_BYTES = 2000;

export type AuthKind = "bearer" | "header" | "basic" | "query" | "none";

export interface ConnectionValues {
  name: string;
  slug: string;
  description: string;
  base_url: string;
  auth_kind: AuthKind;
  auth_parameter: string;
  secret: string;
  people: string[];
  groups: string[];
}

export interface RequestValues {
  level: AccessLevel;
  reason: string;
}

const bytes = (text: string): number => new TextEncoder().encode(text).length;

const atMostBytes = (max: number, label: string) => (value: unknown): string | null =>
  typeof value === "string" && bytes(value) > max ? `${label} can be at most ${max} bytes; shorten it.` : null;

/** What `validate_base_url` takes: an absolute http(s) URL with a host, and no credentials, query or fragment. */
export function baseUrlProblem(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Enter a full address that starts with https://.";
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return "Enter a full address that starts with https://.";
  if (url.username || url.password) return "Leave the user name and password out of the address; put the secret below.";
  if (text.includes("?") || text.includes("#")) return "Leave the query string and # part out of the address.";
  return null;
}

/** The characters `HeaderName::from_bytes` takes: an HTTP token. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const connectionRules: FormRules<ConnectionValues> = {
  name: { required: true, maxLength: MAX_NAME_BYTES, check: atMostBytes(MAX_NAME_BYTES, "Name") },
  slug: {
    required: true,
    maxLength: MAX_SLUG_BYTES,
    pattern: /^[a-z0-9-]+$/,
    message: "Use lowercase letters, digits and dashes.",
  },
  description: { check: atMostBytes(MAX_DESCRIPTION_BYTES, "Description") },
  base_url: { label: "Upstream base URL", required: true, check: (value) => (typeof value === "string" ? baseUrlProblem(value.trim()) : null) },
  auth_parameter: {
    check: (value, values) => {
      const text = typeof value === "string" ? value.trim() : "";
      if (values.auth_kind === "header" && !HEADER_NAME.test(text)) return "Use a header name such as X-Api-Key: letters, digits and - only.";
      return null;
    },
  },
};

/**
 * The header or query name is needed for those two kinds only. A rule's `check` runs only on a value that is not
 * empty, so the form's submit asks this before it sends anything and shows the answer on the field.
 */
export function missingParameter(values: Pick<ConnectionValues, "auth_kind" | "auth_parameter">): { code: string; message: string; fields: Record<string, string> } | null {
  if (values.auth_kind !== "header" && values.auth_kind !== "query") return null;
  if (values.auth_parameter.trim()) return null;
  const message = values.auth_kind === "header" ? "Header name is required." : "Query parameter is required.";
  return { code: "invalid_auth_parameter", message, fields: { auth_parameter: message } };
}

export const requestRules: FormRules<RequestValues> = {
  reason: {
    label: "Reason for access",
    required: true,
    maxLength: MAX_REASON_BYTES,
    check: atMostBytes(MAX_REASON_BYTES, "Reason for access"),
  },
};

/** Where the server's errors land on the connection form; its answers name no field, only a code. */
export const connectionServerCodes = {
  invalid_name: "name",
  invalid_slug: "slug",
  already_exists: "slug",
  invalid_description: "description",
  invalid_base_url: "base_url",
  invalid_auth_parameter: "auth_parameter",
  invalid_secret: "secret",
  secret_not_used: "secret",
} as const;

export const requestServerCodes = { invalid_reason: "reason" } as const;
