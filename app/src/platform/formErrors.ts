// Where the platform's answers land on a form.
// A value that does not fit its type comes back as `invalid_input`,
// with `error.fields` naming its path (`server/src/modules/platform/error.ts`).
// `tags[1]` is written `tags.1`, and inside a batch the path is `ops.N.<path>` (`atOp` in `apis/batch.ts`).
// A bad spec, layout or plugin document still comes back as `invalid_spec` with no `error.fields`.
// Only its message names the path, as `<path>: <reason>`.
// For a whole spec, several of those follow `spec: `, joined by `; `.
import { ApiError } from "../api/client";

/** Which form field a path belongs to; null when it belongs to none. */
export type FieldOf = (path: string) => string | null | undefined;

/** A reason about a nested path (`fields.status.default` on `fields`) keeps the path in front. */
const said = (path: string, reason: string) => (/[.[]/.test(path) ? `${path}: ${reason}` : reason);

const add = (fields: Record<string, string>, field: string, message: string) => {
  fields[field] = fields[field] ? `${fields[field]}; ${message}` : message;
};

/**
 * An `invalid_spec` answer with `fields` read from its message. A path that maps to no field keeps its own name, so
 * the form tells it at the top instead of dropping it. Any other answer, and one that already names its fields,
 * passes through.
 */
export function pathFields(error: unknown, fieldOf: FieldOf): unknown {
  if (!(error instanceof ApiError) || error.code !== "invalid_spec" || Object.keys(error.fields).length > 0) return error;
  const fields: Record<string, string> = {};
  for (const part of error.message.replace(/^spec: /, "").split("; ")) {
    const at = part.indexOf(": ");
    if (at <= 0) return error;
    const path = part.slice(0, at);
    add(fields, fieldOf(path) ?? path, said(path, part.slice(at + 2)));
  }
  return new ApiError(error.status, error.code, error.message, "", fields);
}

/** `ops.3.tags.1` as `tags.1`: a batch names the op in front of the record's own path. */
const withoutOp = (path: string) => path.replace(/^ops\.\d+\./, "");

/** `tags.1: must be a string` as "Item 2: must be a string": the item of a list field, counted from one. */
function itemReason(rest: string, reason: string): string {
  const index = /^(\d+)$/.exec(rest)?.[1];
  return index === undefined ? `${rest}: ${reason}` : `Item ${Number(index) + 1}: ${reason}`;
}

/**
 * A record write's `error.fields` with each path on the form field it belongs to:
 * `tags.1` and `ops.0.tags.1` land on `tags`, saying which item.
 * A path that belongs to no field stays as it is, so the form tells it at the top.
 */
export function recordFields(error: ApiError, fieldOf: FieldOf): ApiError {
  const fields: Record<string, string> = {};
  let moved = false;
  for (const [name, reason] of Object.entries(error.fields)) {
    const path = withoutOp(name);
    const top = path.split(".")[0] ?? path;
    const field = fieldOf(top);
    if (!field) {
      add(fields, name, reason);
      continue;
    }
    const rest = path.slice(top.length + 1);
    add(fields, field, rest ? itemReason(rest, reason) : reason);
    moved ||= field !== name;
  }
  return moved ? new ApiError(error.status, error.code, error.message, error.hint, fields) : error;
}
