import { describe, expect, test } from "bun:test";

import { deserializeJsonText, jsonText, OmzError, SerdeError } from "../../../core/index.ts";
import { errorBody, errorStatus, invalidInput } from "../error.ts";
import {
  atOp,
  type BatchBody,
  BatchBodySchema,
  type BatchOp,
  BatchOpSchema,
  batchBody,
  batchOp,
  resolve,
  run,
  serializeBatchOp,
} from "./batch.ts";

/// A `BatchOp` read from JSON text (or a value written as JSON) by core's serde layer.
function op(json: unknown): BatchOp {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  return batchOp(deserializeJsonText(text, BatchOpSchema, { paths: true }));
}

/// A `BatchBody` read from JSON text (or a value written as JSON) by core's serde layer.
function body(json: unknown): BatchBody {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  return batchBody(deserializeJsonText(text, BatchBodySchema, { paths: true }));
}

/// `refused` when `text` read as `schema` is refused with a `SerdeError` (throws when it is read).
function refusal(text: string, schema: typeof BatchOpSchema | typeof BatchBodySchema): "refused" {
  try {
    deserializeJsonText(text, schema, { paths: true });
  } catch (error) {
    if (error instanceof SerdeError) return "refused";
    throw error;
  }
  throw new Error(`${text} was read`);
}

describe("batch", () => {
  test("refs_become_ids_anywhere_in_an_op", () => {
    const refs = new Map([["a", "0199"]]);
    const update = op({
      op: "update",
      id: "$ref:a",
      patch: { parent: "$ref:a", list: ["$ref:a", 1, null, true] },
      expect: { x: "$refs" },
    });
    const resolved = serializeBatchOp(resolve(update, refs));
    expect(resolved).toEqual({
      op: "update",
      id: "0199",
      patch: { parent: "0199", list: ["0199", 1, null, true] },
      expect: { x: "$refs" },
    });
    const unknown = op({ op: "delete", id: "$ref:b" });
    let error: unknown;
    try {
      resolve(unknown, refs);
    } catch (thrown) {
      error = thrown;
    }
    expect(errorBody(error).error.message).toBe("$ref:b: names no earlier create's ref");
  });

  test("op_errors_name_their_index", () => {
    const domain = atOp(2, OmzError.domain(409, "immutable", "part cannot change", "h"));
    expect(errorBody(domain).error.message).toBe("ops[2]: part cannot change");
    expect(errorStatus(domain)).toBe(409);
    const bad = atOp(0, OmzError.badRequest("invalid_id", "id: x"));
    expect(errorBody(bad).error.message).toBe("ops[0]: id: x");
    const input = errorBody(atOp(3, invalidInput("tags[1]", "must be a string"))).error;
    expect(input.message).toBe("ops[3]: tags[1]: must be a string");
    expect(Object.entries(input.fields ?? {})).toEqual([["ops.3.tags.1", "must be a string"]]);
    const other = atOp(1, OmzError.notFound("record"));
    expect(errorBody(other).error.message).toBe("record not found");
  });

  // Checks of the TypeScript port itself (no Rust twin).

  test("bodies read as serde reads them", () => {
    const read = body({
      ops: [{ op: "create", data: { a: 1 }, ref: null }, { op: "delete", id: "x", expect: null }],
      note: null,
    });
    expect(read).toEqual({ ops: [{ op: "create", data: { a: 1 } }, { op: "delete", id: "x" }] });
    expect(body({ ops: [{ op: "update", id: "x", patch: {}, expect: { b: 1, a: null } }], note: "n" })).toEqual({
      ops: [{ op: "update", id: "x", patch: {}, expect: { a: null, b: 1 } }],
      note: "n",
    });
    expect(refusal('{"ops":[],"extra":1}', BatchBodySchema)).toBe("refused");
    expect(refusal("{}", BatchBodySchema)).toBe("refused");
    expect(refusal('{"op":"delete","id":"x","patch":{}}', BatchOpSchema)).toBe("refused");
    expect(refusal('{"op":"upsert","id":"x"}', BatchOpSchema)).toBe("refused");
    expect(refusal('{"op":"update","id":"x"}', BatchOpSchema)).toBe("refused");
    // An op's refusal refuses the whole body.
    expect(refusal('{"ops":[{"op":"create","data":[]}]}', BatchBodySchema)).toBe("refused");
  });

  test("numbers keep their serde form through refs", () => {
    const create = op('{"op":"create","data":{"a":"$ref:a","f":1.0,"big":12345678901234567890,"list":[1e-7,{"x":2.50}]}}');
    const resolved = serializeBatchOp(resolve(create, new Map([["a", "0199"]])));
    expect(jsonText(resolved)).toBe(
      '{"op":"create","data":{"a":"0199","big":12345678901234567890,"f":1.0,"list":[1e-7,{"x":2.5}]}}',
    );
    for (const text of ['{"op":"create","data":1.0}', '{"op":"create","data":12345678901234567890}', '{"op":"create"}']) {
      expect(refusal(text, BatchOpSchema)).toBe("refused");
    }
  });

  test("the first unknown ref in key order is named", () => {
    const create = op({ op: "create", data: { z: "$ref:z", a: "$ref:a" } });
    let error: unknown;
    try {
      resolve(create, new Map());
    } catch (thrown) {
      error = thrown;
    }
    expect(errorBody(error).error.message).toBe("$ref:a: names no earlier create's ref");
    // Rust walks `to_value(op)`, a map in key order: `expect` before `id` before `patch`.
    const update = op({ op: "update", patch: { a: "$ref:p" }, id: "$ref:i", expect: { a: "$ref:e" } });
    try {
      resolve(update, new Map());
    } catch (thrown) {
      error = thrown;
    }
    expect(errorBody(error).error.message).toBe("$ref:e: names no earlier create's ref");
  });

  // `max_ops` is a `usize` read from a stored setting.
  // Values beyond 2^53 are compared and written exactly.
  // The size check runs before the connection or writer is used.
  test("max_ops stays exact beyond 2^53", async () => {
    for (const max of [9007199254740993n, 18446744073709551615n]) {
      let error: unknown;
      try {
        await run(null as never, null as never, { ops: [] }, max);
      } catch (thrown) {
        error = thrown;
      }
      expect(errorStatus(error)).toBe(400);
      expect(errorBody(error).error.message).toBe(`ops: must hold 1-${max} ops`);
    }
  });
});
