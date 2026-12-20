import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ADDED_SINCE_V025, expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";

const GOLDEN = join(import.meta.dir, "../../../../tests/parity/golden");

interface GoldenMigration {
  crate: string;
  version: number;
  description: string;
  file: string;
  bytes: number;
  sha384: string;
}

describe("docs parity goldens", () => {
  // v0.3.0 adds `DocsPage.labels` (`ADDED_SINCE_V025`); without exactly that, the fragment is v0.2.5's.
  test("openapi fragment", () => {
    expect(ADDED_SINCE_V025.docs).toEqual({ properties: { DocsPage: ["labels"] } });
    const page = (spec().openapi() as { components: { schemas: Record<string, unknown> } }).components.schemas[
      "DocsPage"
    ] as { allOf: { properties?: Record<string, unknown>; required?: string[] }[] };
    const own = page.allOf[1];
    expect(own?.properties?.["labels"]).toEqual({
      type: "array",
      items: { type: "string" },
      description: "The page's label names, sorted as the label writes answer them. Since 0.3.0.",
    });
    expect(own?.required).toContain("labels");
    expectOpenApiMatchesGolden(spec());
  });

  test("the migrations are byte-identical to the Rust crate's", () => {
    const { migrations } = JSON.parse(readFileSync(join(GOLDEN, "migrations.json"), "utf8")) as {
      migrations: GoldenMigration[];
    };
    const want = migrations.filter((m) => m.crate === "omz-docs").toSorted((a, b) => a.version - b.version);
    const dir = join(import.meta.dir, "migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .toSorted();
    expect(files).toEqual(want.map((m) => m.file));
    for (const m of want) {
      const bytes = readFileSync(join(dir, m.file));
      expect([m.file, bytes.length, createHash("sha384").update(bytes).digest("hex")]).toEqual([
        m.file,
        m.bytes,
        m.sha384,
      ]);
    }
  });
});
