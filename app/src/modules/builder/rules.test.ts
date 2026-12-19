import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MAX_API_TITLE, NODE_ID, OVERLAY_SLUG, PLUGIN_ID } from "./rules";
import { MAX_FIELDS, META_COLUMNS, NAME, SLUG } from "./specEdit";

const server = (path: string) => readFileSync(new URL(`../../../../server/src/modules/platform/${path}`, import.meta.url), "utf8");

describe("Builder rules follow the server", () => {
  it("uses the spec limits of spec.ts and manage.ts", () => {
    const spec = server("apis/spec.ts");
    expect(spec).toContain("const MAX_SLUG = 30;");
    expect(spec).toContain("const MAX_FIELD_NAME = 40;");
    expect(spec).toContain(`const MAX_FIELDS = ${MAX_FIELDS};`);
    expect(spec).toContain(`charCount(spec.title) > ${MAX_API_TITLE}`);
    expect(spec).toContain(`[${META_COLUMNS.map((name) => `"${name}"`).join(", ")}]`);
    expect(spec).toContain(`\`${NAME.source}\``);
    expect(server("apis/manage.ts")).toContain(`"must match ${SLUG.source}"`);
  });

  it("uses the plugin and layout patterns of the server", () => {
    expect(server("plugins/index.ts")).toContain(`\`${PLUGIN_ID.source}\``);
    expect(server("layout/http.ts")).toContain(`"must match ${OVERLAY_SLUG.source} and not start with person-"`);
    expect(server("layout/http.ts")).toContain(`"must match ${NODE_ID.source.replaceAll("\\/", "/")}"`);
  });
});
