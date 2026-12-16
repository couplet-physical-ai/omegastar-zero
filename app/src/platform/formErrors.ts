// The platform answers a bad value or document with `invalid_input` or `invalid_spec`
// (`crates/omz-platform/src/error.rs`), naming the path in the message as `<path>: <reason>` (several joined by `; `
// after `spec: ` for a whole spec) and sending no `error.fields` yet. This reads those paths into `fields`, so the
// shared form shows each reason on its field. An answer that already carries `error.fields` passes through.
import { ApiError } from "../api/client";

const PATH_CODES: ReadonlySet<string> = new Set(["invalid_input", "invalid_spec"]);

/**
 * `error` with `fields` read from its message. `fieldOf` names the form field a path belongs to; a path that maps to
 * none keeps its own name, so the form tells it at the top instead of dropping it. A reason about a deeper path than
 * its field (`fields.status.default` on `fields`) keeps the path in front.
 */
export function pathFields(error: unknown, fieldOf: (path: string) => string | null | undefined): unknown {
  if (!(error instanceof ApiError) || !PATH_CODES.has(error.code) || Object.keys(error.fields).length > 0) return error;
  const fields: Record<string, string> = {};
  for (const part of error.message.replace(/^spec: /, "").split("; ")) {
    const at = part.indexOf(": ");
    if (at <= 0) return error;
    const path = part.slice(0, at);
    const reason = part.slice(at + 2);
    const field = fieldOf(path) ?? path;
    const said = field === path ? reason : `${path}: ${reason}`;
    fields[field] = fields[field] ? `${fields[field]}; ${said}` : said;
  }
  return new ApiError(error.status, error.code, error.message, "", fields);
}
