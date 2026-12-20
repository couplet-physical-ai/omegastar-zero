import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { type Change, type PlanResult, changeDdl, changeSchema, indexName, plan } from "./migrate.ts";
import { type ApiSpec, parseApiSpec } from "./spec.ts";

function spec(fields: unknown, unique: unknown): ApiSpec {
  return parseApiSpec({ title: "T", fields, rules: { unique } });
}

function base(): ApiSpec {
  return spec({ name: { type: "string" }, qty: { type: "integer" } }, [{ name: "by_name", fields: ["name"] }]);
}

function changes(result: PlanResult): Change[] {
  if (!result.ok) {
    throw new Error(`expected changes, got issues ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function reasons(result: PlanResult): [string, string][] {
  if (result.ok) {
    throw new Error(`expected issues, got changes ${JSON.stringify(result.value)}`);
  }
  return result.error.map((i): [string, string] => [i.path, i.reason]);
}

describe("migrate", () => {
  test("a_new_api_creates_its_table_columns_and_indexes", () => {
    expect(changes(plan(null, base(), []))).toStrictEqual([
      { op: "create_table" },
      { op: "add_column", field: "name", column_type: "text" },
      { op: "add_column", field: "qty", column_type: "bigint" },
      { op: "create_unique", name: "by_name", fields: ["name"] },
    ]);
  });

  test("the_same_spec_changes_nothing", () => {
    expect(changes(plan(base(), base(), []))).toStrictEqual([]);
  });

  test("new_fields_add_columns_and_new_rules_add_indexes", () => {
    const next = spec({ name: { type: "text" }, qty: { type: "integer" }, due: { type: "date" } }, [
      { name: "by_name", fields: ["name"] },
      { name: "pair", fields: ["name", "due"] },
    ]);
    expect(changes(plan(base(), next, []))).toStrictEqual([
      { op: "add_column", field: "due", column_type: "date" },
      { op: "create_unique", name: "pair", fields: ["name", "due"] },
    ]);
  });

  test("from_renames_the_column_and_keeps_the_index", () => {
    const next = spec({ title: { type: "string", from: "name" }, qty: { type: "integer" } }, [
      { name: "by_name", fields: ["title"] },
    ]);
    expect(changes(plan(base(), next, []))).toStrictEqual([{ op: "rename_column", from: "name", to: "title" }]);
    const again = changes(plan(next, next, []));
    expect(again).toStrictEqual([]);
  });

  test("changed_rules_are_rebuilt", () => {
    const next = spec({ name: { type: "string" }, qty: { type: "integer" } }, [
      { name: "by_name", fields: ["name", "qty"] },
    ]);
    expect(changes(plan(base(), next, []))).toStrictEqual([
      { op: "drop_unique", name: "by_name" },
      { op: "create_unique", name: "by_name", fields: ["name", "qty"] },
    ]);
  });

  test("removing_a_field_needs_drop", () => {
    const next = spec({ name: { type: "string" } }, [{ name: "by_name", fields: ["name"] }]);
    expect(reasons(plan(base(), next, []))).toStrictEqual([
      ["fields.qty", "was removed; list it in drop to delete its column and its data"],
    ]);
    expect(changes(plan(base(), next, ["qty"]))).toStrictEqual([{ op: "drop_column", field: "qty" }]);
  });

  test("refusals_name_their_path", () => {
    const cases: [unknown, string[], string[]][] = [
      [{ name: { type: "integer" }, qty: { type: "integer" } }, [], ["fields.name"]],
      [
        { name: { type: "string" }, qty: { type: "integer" }, x: { type: "string", from: "nope" } },
        [],
        ["fields.x.from"],
      ],
      [
        { name: { type: "string" }, qty: { type: "integer" }, x: { type: "string", from: "name" } },
        [],
        ["fields.x.from"],
      ],
      [{ name: { type: "string" }, x: { type: "string", from: "qty" } }, [], ["fields.x.from", "fields.qty"]],
      [{ name: { type: "string" }, qty: { type: "integer" } }, ["qty"], ["drop[0]"]],
      [{ name: { type: "string" }, qty: { type: "integer" } }, ["zzz"], ["drop[0]"]],
    ];
    for (const [fields, drop, paths] of cases) {
      const next = spec(fields, [{ name: "by_name", fields: ["name"] }]);
      const got = reasons(plan(base(), next, drop));
      expect(got.map(([p]) => p), JSON.stringify(fields)).toStrictEqual(paths);
    }
    const twice = spec(
      {
        name: { type: "string" },
        a: { type: "integer", from: "qty" },
        b: { type: "integer", from: "qty" },
      },
      [{ name: "by_name", fields: ["name"] }],
    );
    expect(reasons(plan(base(), twice, []))).toStrictEqual([["fields.b.from", "another field already renames it"]]);
  });

  test("ddl_quotes_names_and_uses_the_slug_table", () => {
    const cases: [Change, string][] = [
      [
        { op: "add_column", field: "order", column_type: "bigint" },
        'ALTER TABLE omz.x_buy_list ADD COLUMN "order" bigint',
      ],
      [{ op: "rename_column", from: "a", to: "b" }, 'ALTER TABLE omz.x_buy_list RENAME COLUMN "a" TO "b"'],
      [{ op: "drop_column", field: "a" }, 'ALTER TABLE omz.x_buy_list DROP COLUMN "a"'],
      [
        { op: "create_unique", name: "u", fields: ["a", "b"] },
        'CREATE UNIQUE INDEX "x_buy_list__u" ON omz.x_buy_list ("a", "b")',
      ],
      [{ op: "drop_unique", name: "u" }, 'DROP INDEX IF EXISTS omz."x_buy_list__u"'],
    ];
    for (const [change, sql] of cases) {
      expect(changeDdl(change, "buy-list")).toBe(sql);
    }
    expect(
      changeDdl({ op: "create_table" }, "buy-list").startsWith("CREATE TABLE omz.x_buy_list (id uuid PRIMARY KEY"),
    ).toBe(true);
    expect(indexName("a-b", "r")).toBe("x_a_b__r");
  });

  // Not in the Rust tests: the wire shape serde gives `Change` (tag first, fields in declaration order)
  // and the full CREATE TABLE statement.
  test("changes_serialize_as_the_tagged_enum", () => {
    const planned = changes(plan(null, base(), []));
    expect(JSON.stringify(planned)).toBe(
      '[{"op":"create_table"},{"op":"add_column","field":"name","column_type":"text"},' +
        '{"op":"add_column","field":"qty","column_type":"bigint"},' +
        '{"op":"create_unique","name":"by_name","fields":["name"]}]',
    );
    expect(changeDdl({ op: "create_table" }, "buy-list")).toBe(
      "CREATE TABLE omz.x_buy_list (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), " +
        "updated_at timestamptz NOT NULL DEFAULT now(), created_by uuid, updated_by uuid)",
    );
  });

  // The `Change` component schema the Rust `#[derive(ToSchema)]` made, as v0.2.5 serves it in the platform's
  // OpenAPI document. A missing golden file fails the test.
  test("change_schema_matches_the_golden_platform_document", async () => {
    const file = Bun.file(resolve(import.meta.dir, "../../../../../tests/parity/golden/openapi-platform.json"));
    const golden = (await file.json()) as { components?: { schemas?: Record<string, Record<string, unknown>> } };
    const change = golden.components?.schemas?.Change;
    expect(change).toBeDefined();
    expect<unknown>(changeSchema()).toStrictEqual(change);
  });
});
