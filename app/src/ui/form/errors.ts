// A failed submit as the form shows it: the server's `error.fields` on their fields, everything else as one
// message at the top of the form. Works on the app's `ApiError` and on any `{ code, message, hint, fields }`, such as
// a plugin's `SdkError`.
import type { FieldErrors } from "./rules";

export interface ServerErrorMap {
  /** Request body field to form field, where the names differ (`department_id` to `departmentId`). */
  fields?: Readonly<Record<string, string>>;
  /** Error code to the form field it is about, for answers that name no field (`already_exists` to `email`). */
  codes?: Readonly<Record<string, string>>;
}

export interface FormFailure {
  fields: FieldErrors;
  /** What to show above the form, or null when every problem sits on a field. */
  message: string | null;
}

interface ErrorLike {
  code?: unknown;
  message?: unknown;
  hint?: unknown;
  fields?: unknown;
}

/** Hints written for API callers, which say nothing to a person filling in a form. */
const DEVELOPER_HINTS = new Set([
  "Check the request against the API reference.",
  "Fix the fields named in error.fields and send the request again.",
  "Reload the resource and try again.",
  "Check the id or path.",
  "Check the ids this request refers to.",
]);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A server message as a sentence: capital first letter and a full stop. */
export function sentence(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return trimmed;
  // An email address, a path or an identifier at the start keeps its case.
  const lead = trimmed.split(/\s/, 1)[0] ?? "";
  const first = /^[a-z][a-z'’-]*[,:;]?$/.test(lead) ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/**
 * The field errors and the message for `error`. `known` lists the form's fields: a server field that maps to none
 * of them is told in the message instead, so nothing the server said is dropped.
 */
export function formFailure(error: unknown, known: ReadonlySet<string>, map: ServerErrorMap = {}): FormFailure {
  const raw: ErrorLike = typeof error === "object" && error !== null ? (error as ErrorLike) : { message: String(error) };
  const code = text(raw.code);
  const fields: FieldErrors = {};
  const leftover: string[] = [];
  if (raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)) {
    for (const [name, message] of Object.entries(raw.fields as Record<string, unknown>)) {
      const words = text(message);
      if (!words) continue;
      const field = map.fields?.[name] ?? name;
      if (known.has(field)) fields[field] = sentence(words);
      else leftover.push(`${name}: ${words}`);
    }
  }
  const byCode = code ? map.codes?.[code] : undefined;
  if (byCode && known.has(byCode) && !fields[byCode]) {
    const hint = text(raw.hint);
    const words = [sentence(text(raw.message) || "This value was not accepted"), hint && !DEVELOPER_HINTS.has(hint) ? sentence(hint) : ""];
    fields[byCode] = words.filter(Boolean).join(" ");
  }
  if (Object.keys(fields).length > 0 && leftover.length === 0) {
    // The server's advice (what to check, what to send instead) stays with its field, or above the form.
    const hint = text(raw.hint);
    const advice = hint && !DEVELOPER_HINTS.has(hint) ? sentence(hint) : "";
    const names = Object.keys(fields);
    if (!advice || names.some((name) => fields[name]?.includes(advice))) return { fields, message: null };
    const [only] = names;
    if (names.length === 1 && only) {
      fields[only] = `${fields[only]} ${advice}`;
      return { fields, message: null };
    }
    return { fields, message: advice };
  }
  return { fields, message: failureMessage(raw, code, leftover) };
}

function failureMessage(raw: ErrorLike, code: string, leftover: string[]): string {
  if (code === "network_error") return "The server could not be reached. Your entries are still here; try again.";
  if (code === "db_busy" || code === "service_starting" || code === "chat_starting") {
    return `${sentence(text(raw.message) || "The server is busy")} Your entries are still here; try again in a few seconds.`;
  }
  const message = sentence(text(raw.message) || "This could not be saved");
  const hint = text(raw.hint);
  const parts = [message, ...leftover.map(sentence)];
  if (hint && !DEVELOPER_HINTS.has(hint)) parts.push(sentence(hint));
  return parts.join(" ");
}
