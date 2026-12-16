import { describe, expect, it } from "vitest";

import { ApiError } from "../api/client";
import { pathFields, recordFields } from "./formErrors";
import { recordFailure } from "./recordRules";
import type { Collection } from "./types";

const ORDERS: Collection = { title: "Orders", fields: { name: { type: "string" }, tags: { type: "array", items: { type: "string" } } } };

const known = (name: string) => (name in ORDERS.fields ? name : null);
const fieldsOf = (error: unknown) => (error as ApiError).fields;

describe("Where the platform's answers land", () => {
  it("puts a record path the server names on its field, inside a batch too", () => {
    expect(fieldsOf(recordFields(new ApiError(400, "invalid_input", "tags[1]: must be a string", "", { "tags.1": "must be a string" }), known))).toEqual({
      tags: "Item 2: must be a string",
    });
    expect(fieldsOf(recordFields(new ApiError(400, "invalid_input", "ops[3]: name: too long", "", { "ops.3.name": "too long" }), known))).toEqual({ name: "too long" });
    expect(fieldsOf(recordFields(new ApiError(400, "invalid_input", "ops: must hold 1-100 ops", "", { ops: "must hold 1-100 ops" }), known))).toEqual({
      ops: "must hold 1-100 ops",
    });
  });

  it("reads a record's 409 refusals from their message and leaves invalid_input to error.fields", () => {
    const immutable = recordFailure(new ApiError(409, "immutable", "name cannot change once set (stored a)", ""), ORDERS);
    expect(fieldsOf(immutable)).toEqual({ name: "name cannot change once set (stored a)" });
    const unnamed = recordFailure(new ApiError(400, "invalid_input", "name: too long", ""), ORDERS);
    expect(fieldsOf(unnamed)).toEqual({});
  });

  it("reads the paths of an invalid_spec answer from its message", () => {
    const spec = pathFields(new ApiError(400, "invalid_spec", "spec: title: must not be empty; fields.a.max: must be positive", ""), (path) => (path.startsWith("fields") ? "fields" : path));
    expect(fieldsOf(spec)).toEqual({ title: "must not be empty", fields: "fields.a.max: must be positive" });
    const input = new ApiError(400, "invalid_input", "url: bad", "", { url: "bad" });
    expect(pathFields(input, () => "other")).toBe(input);
  });
});
