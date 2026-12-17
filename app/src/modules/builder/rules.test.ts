import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MAX_API_TITLE, NODE_ID, OVERLAY_SLUG, PLUGIN_ID } from "./rules";
import { MAX_FIELDS, META_COLUMNS, NAME, SLUG } from "./specEdit";

const rust = (path: string) => readFileSync(new URL(`../../../../crates/omz-platform/src/${path}`, import.meta.url), "utf8");

describe("Builder rules follow the server", () => {
  it("uses the spec limits of spec.rs and manage.rs", () => {
    const spec = rust("apis/spec.rs");
    expect(spec).toContain("const MAX_SLUG: usize = 30;");
    expect(spec).toContain("const MAX_FIELD_NAME: usize = 40;");
    expect(spec).toContain(`const MAX_FIELDS: usize = ${MAX_FIELDS};`);
    expect(spec).toContain(`self.title.chars().count() > ${MAX_API_TITLE}`);
    expect(spec).toContain(`[${META_COLUMNS.map((name) => `"${name}"`).join(", ")}]`);
    expect(spec).toContain(`\`${NAME.source}\``);
    expect(rust("apis/manage.rs")).toContain(`"must match ${SLUG.source}"`);
  });

  it("uses the plugin and layout patterns of the server", () => {
    expect(rust("plugins/mod.rs")).toContain(`\`${PLUGIN_ID.source}\``);
    expect(rust("layout/http.rs")).toContain(`"must match ${OVERLAY_SLUG.source} and not start with person-"`);
    expect(rust("layout/http.rs")).toContain(`"must match ${NODE_ID.source.replaceAll("\\/", "/")}"`);
  });
});
