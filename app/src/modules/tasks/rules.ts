// The Tasks forms' field rules. They mirror the server, which stays the source of truth:
// `server/src/modules/tasks/api.ts` (`KEYS_MIN`, `KEYS_MAX` and `keyOf`, `nameOf`, `titleOf`, `bodyOf`).
// `rules.test.ts` reads that file and fails when a rule here drifts from it.
// The length caps on names, titles and labels are the app's own.
import type { FieldRule } from "../../ui";

export const KEY_MIN = 2;
export const KEY_MAX = 10;
export const MAX_PROJECT_NAME = 120;
export const MAX_TITLE = 500;
export const MAX_LABEL_NAME = 40;

/** 2 to 10 letters and digits, starting with a letter; the server upper-cases it (`key_of`). */
export const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{1,9}$/;

export const projectName: FieldRule = { label: "Name", required: true, maxLength: MAX_PROJECT_NAME };

export const projectKey: FieldRule = {
  label: "Key",
  required: true,
  minLength: KEY_MIN,
  maxLength: KEY_MAX,
  pattern: KEY_PATTERN,
  message: "2 to 10 capital letters or digits, starting with a letter.",
};

export const taskTitle: FieldRule = { label: "Title", required: true, maxLength: MAX_TITLE };

export const commentBody: FieldRule = { label: "Comment", required: true };

export const labelName: FieldRule = { label: "Name", required: true, maxLength: MAX_LABEL_NAME };

/** A label's colour, `#rrggbb` as the server checks it. */
export const labelColor: FieldRule = {
  label: "Colour",
  required: true,
  check: (value) => (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? null : "Pick a colour"),
};

/**
 * Where the server's codes land on the project form, for the answer that names no field: a taken key is a 409.
 * The rest (`invalid_name`, `invalid_key`) name their field in `error.fields`.
 */
export const projectServerCodes = { project_key_taken: "key" } as const;
