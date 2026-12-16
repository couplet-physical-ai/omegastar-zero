import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  KEY_RE,
  MAX_COMMENT_BYTES,
  MAX_ICON,
  MAX_REQUEST_NOTE,
  MAX_SPACE_DESCRIPTION,
  MAX_SPACE_NAME,
  MAX_TEAM_KEY,
  MAX_TEMPLATE_CATEGORY,
  MAX_TEMPLATE_DESCRIPTION,
  MAX_TEMPLATE_NAME,
  MAX_TITLE,
  MAX_VERSION_LABEL,
} from "./rules";

const rust = (path: string) => readFileSync(new URL(`../../../../crates/${path}`, import.meta.url), "utf8");

describe("Docs rules follow the server", () => {
  it("spaces: name, description, icon and the key", () => {
    const spaces = rust("omz-docs/src/spaces.rs");
    // `check_text` names each field that is too long in error.fields.
    expect(spaces).toContain(`("name", name.map(str::trim), ${MAX_SPACE_NAME}),`);
    expect(spaces).toContain(`("description", description, ${MAX_SPACE_DESCRIPTION}),`);
    expect(spaces).toContain(`("icon", icon, ${MAX_ICON}),`);
    // A taken or malformed key lands on the key field.
    expect(spaces).toMatch(/Error::field\(\s*"docs_space_key_taken",\s*"key"/);
    expect(spaces).toMatch(/Error::field\(\s*"docs_space_key_invalid",\s*"key"/);
    expect(rust("omz-docmodel/src/keys.rs")).toContain(`pub const MAX_TEAM_KEY: usize = ${MAX_TEAM_KEY};`);
    expect(KEY_RE.source).toBe(`^[A-Z][A-Z0-9]{1,${MAX_TEAM_KEY - 1}}$`);
  });

  it("page titles, templates, version names, comments and access requests", () => {
    expect(rust("omz-docs/src/limits.rs")).toContain(`pub const MAX_TITLE: usize = ${MAX_TITLE};`);
    const templates = rust("omz-docs/src/templates.rs");
    expect(templates).toContain(`bounded("name", n, ${MAX_TEMPLATE_NAME})`);
    expect(templates).toContain(`bounded("category", c, ${MAX_TEMPLATE_CATEGORY})`);
    expect(templates).toContain(`d.chars().count() > ${MAX_TEMPLATE_DESCRIPTION}`);
    expect(templates).toContain(`i.chars().count() > ${MAX_ICON}`);
    expect(rust("omz-docs/src/versions.rs")).toContain(`pub const MAX_LABEL: usize = ${MAX_VERSION_LABEL};`);
    expect(rust("omz-docs/src/m3/comments/body.rs")).toContain(`pub const MAX_BODY_BYTES: usize = ${MAX_COMMENT_BYTES / 1024} * 1024;`);
    expect(rust("omz-docs/src/m3/access_requests/mod.rs")).toContain(`pub const MAX_MESSAGE_CHARS: usize = ${MAX_REQUEST_NOTE};`);
  });
});
