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

const server = (path: string) => readFileSync(new URL(`../../../../server/src/${path}`, import.meta.url), "utf8");

describe("Docs rules follow the server", () => {
  it("spaces: name, description, icon and the key", () => {
    const spaces = server("modules/docs/spaces.ts");
    // `checkText` names each field that is too long in error.fields.
    expect(spaces).toContain(`["name", name === null ? null : trimRust(name), ${MAX_SPACE_NAME}],`);
    expect(spaces).toContain(`["description", description, ${MAX_SPACE_DESCRIPTION}],`);
    expect(spaces).toContain(`["icon", icon, ${MAX_ICON}],`);
    // A taken or malformed key lands on the key field.
    expect(spaces).toMatch(/OmzError\.field\(\s*"docs_space_key_taken",\s*"key"/);
    expect(spaces).toMatch(/OmzError\.field\(\s*"docs_space_key_invalid",\s*"key"/);
    expect(server("lib/docmodel/keys.ts")).toContain(`export const MAX_TEAM_KEY = ${MAX_TEAM_KEY};`);
    expect(KEY_RE.source).toBe(`^[A-Z][A-Z0-9]{1,${MAX_TEAM_KEY - 1}}$`);
  });

  it("page titles, templates, version names, comments and access requests", () => {
    expect(server("modules/docs/limits.ts")).toContain(`export const MAX_TITLE = ${MAX_TITLE};`);
    const templates = server("modules/docs/templates.ts");
    expect(templates).toContain(`bounded("name", name, ${MAX_TEMPLATE_NAME})`);
    expect(templates).toContain(`bounded("category", cat, ${MAX_TEMPLATE_CATEGORY})`);
    expect(templates).toContain(`charCount(desc) > ${MAX_TEMPLATE_DESCRIPTION}`);
    expect(templates).toContain(`charCount(icon) > ${MAX_ICON}`);
    expect(server("modules/docs/versions.ts")).toContain(`export const MAX_LABEL = ${MAX_VERSION_LABEL};`);
    expect(server("modules/docs/m3/comments/body.ts")).toContain(`export const MAX_BODY_BYTES = ${MAX_COMMENT_BYTES / 1024} * 1024;`);
    expect(server("modules/docs/m3/access_requests/index.ts")).toContain(`export const MAX_MESSAGE_CHARS = ${MAX_REQUEST_NOTE};`);
  });
});
