// Defines module-specific failures.

import { OmzError } from "../../core/index.ts";

export function invalidSecret(): OmzError {
  return OmzError.field("invalid_secret", "secret", "A secret is required");
}

export function noSecretAuth(): OmzError {
  return OmzError.badRequest("secret_not_used", "this connection does not use an upstream secret");
}

export function invalidReason(): OmzError {
  return OmzError.field("invalid_reason", "reason", "Use 1 to 2000 characters");
}

export function invalidStatus(): OmzError {
  return OmzError.badRequest("invalid_status", "status is invalid");
}

export function requestDecided(): OmzError {
  return OmzError.conflict("request_already_decided", "access request is no longer pending");
}

export function invalidDatabaseValue(name: string): OmzError {
  return OmzError.domain(
    500,
    "invalid_connection_data",
    `stored ${name} is invalid`,
    "Check the database and server log.",
  );
}

export function missingSecret(): OmzError {
  return OmzError.domain(
    503,
    "connection_secret_missing",
    "upstream secret is not configured",
    "Ask a connections administrator to set the service secret.",
  );
}

export function proxyFailed(code: string, status: number): OmzError {
  return OmzError.domain(status, code, "upstream request could not be completed", "Check the upstream service and retry.");
}

export function bodyTooLarge(): OmzError {
  return OmzError.domain(
    413,
    "body_too_large",
    "request body is larger than 32 MiB or could not be read",
    "Send a smaller body.",
  );
}
