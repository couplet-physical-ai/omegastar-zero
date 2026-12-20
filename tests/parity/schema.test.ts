import { describe, expect, test } from "bun:test";

import type { Json } from "./lib/json.ts";
import { compareStandalone, resolveRef, SchemaComparator } from "./lib/schema.ts";

function doc(schemas: Record<string, Json>): Json {
  return { components: { schemas } };
}

function errors(diffs: ReturnType<typeof compareStandalone>) {
  return diffs.filter((d) => d.kind === "error");
}

const tree = (name: string) =>
  doc({
    [name]: {
      type: "object",
      properties: {
        name: { type: "string" },
        children: { type: "array", items: { $ref: `#/components/schemas/${name}` } },
        parent: { oneOf: [{ type: "null" }, { $ref: `#/components/schemas/${name}` }] },
      },
    },
  });

describe("schema comparator", () => {
  test("a $ref and the same schema inline compare equal, whatever the component name", () => {
    const golden = doc({ Person: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } });
    const actual = doc({ PersonDto: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } });
    const cmp = new SchemaComparator(golden, actual);
    expect(cmp.compare({ $ref: "#/components/schemas/Person" }, "/g", { $ref: "#/components/schemas/PersonDto" }, "/a")).toEqual([]);
    const inline = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };
    expect(cmp.compare({ $ref: "#/components/schemas/Person" }, "/g", inline, "/a")).toEqual([]);
  });

  test("recursive schemas terminate and compare equal", () => {
    const golden = tree("Node");
    const actual = tree("TreeNode");
    const cmp = new SchemaComparator(golden, actual);
    expect(cmp.compare({ $ref: "#/components/schemas/Node" }, "", { $ref: "#/components/schemas/TreeNode" }, "")).toEqual([]);
  });

  test("a difference inside a recursive schema is found, with a pointer into the component", () => {
    const golden = doc({ Node: { type: "object", properties: { size: { type: "integer" }, next: { $ref: "#/components/schemas/Node" } } } });
    const actual = doc({ Node: { type: "object", properties: { size: { type: "number" }, next: { $ref: "#/components/schemas/Node" } } } });
    const diffs = new SchemaComparator(golden, actual).compare({ $ref: "#/components/schemas/Node" }, "", { $ref: "#/components/schemas/Node" }, "");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ rel: "/properties/size/type", kind: "error", golden: "integer", actual: "number", goldenAt: "/components/schemas/Node/properties/size/type" });
  });

  test("nullable and type differences are errors", () => {
    expect(errors(compareStandalone({ type: "string" }, { type: ["string", "null"] }))).toHaveLength(1);
    expect(errors(compareStandalone({ type: "string", nullable: true }, { type: "string" }))).toMatchObject([{ rel: "/nullable", absent: "actual" }]);
    expect(errors(compareStandalone({ type: "integer", format: "int64" }, { type: "integer", format: "int32" }))).toMatchObject([{ rel: "/format" }]);
  });

  test("type must match as written: a string vs a one-item list, and the order of a list, are errors", () => {
    expect(compareStandalone({ type: "string" }, { type: ["string"] })).toEqual([
      {
        rel: "/type",
        kind: "error",
        message: "same type written as a string in golden and as a one-item list in actual",
        golden: "string",
        actual: ["string"],
        goldenAt: "/type",
        actualAt: "/type",
      },
    ]);
    expect(compareStandalone({ type: ["string", "null"] }, { type: ["null", "string"] })).toEqual([
      {
        rel: "/type",
        kind: "error",
        message: "same types in another order",
        golden: ["string", "null"],
        actual: ["null", "string"],
        goldenAt: "/type",
        actualAt: "/type",
      },
    ]);
    // Deep inside a component, with the pointer on both sides.
    const golden = doc({ A: { type: "object", properties: { x: { type: ["integer", "null"] } } } });
    const actual = doc({ B: { type: "object", properties: { x: { type: ["null", "integer"] } } } });
    const d = new SchemaComparator(golden, actual).compare({ $ref: "#/components/schemas/A" }, "/g", { $ref: "#/components/schemas/B" }, "/a");
    expect(d).toMatchObject([
      { rel: "/properties/x/type", kind: "error", message: "same types in another order", goldenAt: "/components/schemas/A/properties/x/type", actualAt: "/components/schemas/B/properties/x/type" },
    ]);
    // Same form, same order: equal. Different types: an error without a form message.
    expect(compareStandalone({ type: ["string", "null"] }, { type: ["string", "null"] })).toEqual([]);
    expect(compareStandalone({ type: "string" }, { type: ["integer"] })).toMatchObject([{ rel: "/type", kind: "error", golden: "string", actual: ["integer"] }]);
    expect(compareStandalone({ type: "string" }, { type: ["integer"] })[0]?.message).toBeUndefined();
  });

  test("required differences name the missing and extra entries; order alone is a warning", () => {
    const d = compareStandalone({ type: "object", required: ["a", "b"] }, { type: "object", required: ["a", "c"] });
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ rel: "/required", kind: "error", message: "only in golden: b; only in actual: c" });
    const order = compareStandalone({ required: ["a", "b"] }, { required: ["b", "a"] });
    expect(order).toMatchObject([{ kind: "order" }]);
  });

  test("properties, enums, items, additionalProperties", () => {
    expect(compareStandalone({ properties: { a: { type: "string" } } }, { properties: { a: { type: "string" }, b: { type: "string" } } })).toMatchObject([
      { rel: "/properties/b", absent: "golden", kind: "error" },
    ]);
    expect(compareStandalone({ enum: ["x", "y"] }, { enum: ["x", "z"] })).toMatchObject([{ rel: "/enum", kind: "error" }]);
    expect(compareStandalone({ enum: ["x", "y"] }, { enum: ["y", "x"] })).toMatchObject([{ rel: "/enum", kind: "order" }]);
    expect(compareStandalone({ items: { type: "string" } }, { items: { type: "integer" } })).toMatchObject([{ rel: "/items/type" }]);
    expect(compareStandalone({ additionalProperties: false }, { additionalProperties: true })).toMatchObject([{ rel: "/additionalProperties" }]);
    expect(compareStandalone({ additionalProperties: { type: "string" } }, {})).toMatchObject([{ rel: "/additionalProperties", absent: "actual" }]);
  });

  test("oneOf members in another order are a warning, a changed member an error", () => {
    const g = { oneOf: [{ type: "null" }, { type: "string" }] };
    expect(compareStandalone(g, { oneOf: [{ type: "string" }, { type: "null" }] })).toMatchObject([{ rel: "/oneOf", kind: "order" }]);
    expect(errors(compareStandalone(g, { oneOf: [{ type: "null" }, { type: "integer" }] }))).toMatchObject([{ rel: "/oneOf/1/type" }]);
    const longer = errors(compareStandalone(g, { oneOf: [{ type: "null" }, { type: "string" }, { type: "integer" }] }));
    expect(longer[0]?.message).toBe("golden has 2 members, actual 3");
    expect(longer[1]).toMatchObject({ rel: "/oneOf/2", absent: "golden", actual: { type: "integer" } });
  });

  test("prose is reported as text, not as an error", () => {
    const d = compareStandalone({ type: "string", description: "A name" }, { type: "string", description: "The name" });
    expect(d).toMatchObject([{ rel: "/description", kind: "text" }]);
  });

  test("sibling keywords of a $ref apply on top of the target", () => {
    const g = doc({ Id: { type: "string" } });
    const r = resolveRef(g, { $ref: "#/components/schemas/Id", format: "uuid" }, "/x");
    expect(r.node).toEqual({ type: "string", format: "uuid" });
    expect(r.at).toBe("/components/schemas/Id");
  });

  test("dangling $refs must dangle the same way on both sides", () => {
    const g = doc({});
    const same = new SchemaComparator(g, g).compare({ $ref: "#/components/schemas/Missing" }, "", { $ref: "#/components/schemas/Missing" }, "");
    expect(same).toEqual([]);
    const resolved = new SchemaComparator(g, doc({ Missing: { type: "string" } })).compare(
      { $ref: "#/components/schemas/Missing" },
      "",
      { $ref: "#/components/schemas/Missing" },
      "",
    );
    expect(resolved[0]?.message).toBe("golden: unresolved $ref #/components/schemas/Missing");
  });
});
