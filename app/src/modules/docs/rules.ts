// The Docs forms' field rules. They mirror the server, which stays the source of truth:
// spaces: `insert` and `check_text` in `crates/omz-docs/src/spaces.rs`, the key `is_team_key` in
// `crates/omz-docmodel/src/keys.rs`; page titles: `MAX_TITLE` in `crates/omz-docs/src/limits.rs` (`check_lengths` in
// `pages.rs`, `copy.rs`); templates: `check_fields` in `templates.rs`; version names: `label` in `versions.rs`;
// comments: `parse` in `m3/comments/body.rs`; access requests: `ask` in `m3/access_requests/ask.rs`.
// `rules.test.ts` reads those files and fails when a limit here drifts from them.
import type { FieldRule, FormRules } from "../../ui";

export const MAX_TEAM_KEY = 16;
export const MAX_SPACE_NAME = 200;
export const MAX_SPACE_DESCRIPTION = 4000;
export const MAX_ICON = 64;
export const MAX_TITLE = 500;
export const MAX_TEMPLATE_NAME = 200;
export const MAX_TEMPLATE_DESCRIPTION = 2000;
export const MAX_TEMPLATE_CATEGORY = 64;
export const MAX_VERSION_LABEL = 200;
export const MAX_COMMENT_BYTES = 64 * 1024;
export const MAX_REQUEST_NOTE = 1000;

/** A team space's key: a capital letter, then capitals or digits, 2 to 16 in all. */
export const KEY_RE = /^[A-Z][A-Z0-9]{1,15}$/;
export const KEY_RULE = "Use 2 to 16 capital letters or digits, starting with a letter.";

export const keyTakenWords = (key: string) => `Another space already uses ${key || "that key"}. Pick a different key.`;

export interface SpaceValues {
  name: string;
  key: string;
  /** The key was typed, so the name no longer rewrites it. */
  keyEdited: boolean;
  description: string;
}

export interface SpaceSettingsValues {
  name: string;
  description: string;
  icon: string;
}

const spaceName: FieldRule = { label: "Name", required: true, maxLength: MAX_SPACE_NAME };

/** Create a space; `taken` are the keys the list already knows, checked before the server is asked. */
export function spaceRules(taken: ReadonlySet<string>): FormRules<SpaceValues> {
  return {
    name: spaceName,
    key: { label: "Key", required: true, pattern: KEY_RE, message: KEY_RULE, check: (value) => (typeof value === "string" && taken.has(value) ? keyTakenWords(value) : null) },
    description: { label: "What it's for", maxLength: MAX_SPACE_DESCRIPTION },
  };
}

export const spaceSettingsRules: FormRules<SpaceSettingsValues> = {
  name: spaceName,
  description: { maxLength: MAX_SPACE_DESCRIPTION },
  icon: { maxLength: MAX_ICON },
};

/** Where a space's refusals land: `POST /spaces` and `PATCH /spaces/{key}`. */
export const spaceServerCodes = {
  docs_space_key_taken: "key",
  docs_space_key_invalid: "key",
  docs_name_required: "name",
} as const;

export const pageTitle: FieldRule = { label: "Title", maxLength: MAX_TITLE };

export interface TemplateValues {
  name: string;
  description: string;
  category: string;
  icon: string;
  scope: string;
  markdown: string;
}

export const templateRules: FormRules<TemplateValues> = {
  name: { label: "Name", required: true, maxLength: MAX_TEMPLATE_NAME },
  description: { maxLength: MAX_TEMPLATE_DESCRIPTION },
  category: { maxLength: MAX_TEMPLATE_CATEGORY },
  icon: { maxLength: MAX_ICON },
};

export const versionLabel: FieldRule = { label: "Version name", required: true, maxLength: MAX_VERSION_LABEL };

const utf8 = new TextEncoder();

/** A comment's text: something to say, and within the body limit (the stored body is larger than its text). */
export const commentBody: FieldRule = {
  label: "Comment",
  required: true,
  check: (value) => (typeof value === "string" && utf8.encode(value).length > MAX_COMMENT_BYTES ? "A comment can be at most 64 KB. Put anything longer on a page and link it." : null),
};

/** Where a comment's refusals land: `POST /pages/{id}/comments` and `PATCH /comments/{id}`. */
export const commentServerFields = { body: "body", body_text: "body", text: "body" } as const;
export const commentServerCodes = { docs_invalid_content: "body" } as const;

export const requestNote: FieldRule = { label: "Note", maxLength: MAX_REQUEST_NOTE };
