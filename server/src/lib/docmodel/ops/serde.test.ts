// Each case in serde.fixture.json comes from a Rust oracle (`serde_path_to_error` over `serde_json`).
// The inputs are `Vec<BlockOp>` and the pages API's strict `OpsIn` struct (`ops` plus an optional `base_rev`).
//
// An accepted case must give the same JSON value.
// A refused case must give the same status (Data 422, Syntax/Eof 400) and path; its text is never compared.
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { SerdeError, deserializeJson, i64Exact, jsonText } from "../../../core/index.ts";
import * as json from "../json.ts";
import type { Json } from "../json.ts";
import { DeError } from "../model.ts";
import { BlockOp } from "./mod.ts";
import { BLOCK_OP_SCHEMA, blockOpFromSerde } from "./serde.ts";
import rows from "./serde.fixture.json" with { type: "json" };

interface Answer {
  ok?: string;
  err?: string;
  class?: string;
}

interface Row {
  in: string | { hex: string };
  vec: Answer;
  ops_in: Answer;
}

const VEC = z.array(BLOCK_OP_SCHEMA);
const OPS_IN = z.strictObject({ ops: z.array(BLOCK_OP_SCHEMA), base_rev: i64Exact().nullish() });

/** What a test compares: the value written as JSON, or a refusal's HTTP status and path. */
interface Outcome {
  ok?: string;
  status?: number;
  path?: string;
}

/**
 * EDGE (core's zod reader): a JSON syntax error has no path, where serde_path_to_error named one.
 * The status is the same. Core's oracle lists such rows as `syntax-path`.
 */
const SYNTAX_PATH: ReadonlySet<number> = new Set([
  112, 113, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 146, 147, 172, 173, 295, 322, 323, 324, 325, 326, 330,
  332, 334, 335, 337, 338, 339, 340, 341, 342, 348, 351, 352, 353, 354, 355, 356,
]);

/** The status without the path, for the `SYNTAX_PATH` rows. */
const status = (o: Outcome): Outcome => (o.ok === undefined ? { status: o.status } : o);

/** The path at the start of serde_path_to_error's text (`ops[0].op: …`), or "" at the root. */
function rustPath(err: string): string {
  const text = err.replace(/ at line \d+ column \d+$/, "");
  const at = text.indexOf(": ");
  const head = at < 0 ? "" : text.slice(0, at);
  return /\s/.test(head) ? "" : head;
}

/** The fixture's answer: its value, or its refusal's status and path (its text is not compared). */
function rust(a: Answer): Outcome {
  if (a.ok !== undefined) return { ok: a.ok };
  return { status: a.class === "Data" ? 422 : 400, path: rustPath(a.err ?? "") };
}

function bytesOf(input: Row["in"]): Uint8Array {
  if (typeof input === "string") return new TextEncoder().encode(input);
  return Uint8Array.from(Buffer.from(input.hex, "hex"));
}

function answer(write: () => unknown): Outcome {
  try {
    return { ok: jsonText(write()) };
  } catch (e) {
    if (!(e instanceof SerdeError)) throw e;
    return { status: e.kind === "data" ? 422 : 400, path: e.path };
  }
}

function vecAnswer(bytes: Uint8Array): Outcome {
  return answer(() => deserializeJson(bytes, VEC).map((op) => BlockOp.toJson(blockOpFromSerde(op))));
}

function opsInAnswer(bytes: Uint8Array): Outcome {
  return answer(() => {
    const body = deserializeJson(bytes, OPS_IN);
    return { ops: body.ops.map((op) => BlockOp.toJson(blockOpFromSerde(op))), base_rev: body.base_rev ?? null };
  });
}

/** The ops of a text input written in serde's sequence form (`["delete", "x"]`), if any. */
function arrayFormOps(bytes: Uint8Array): Json[] {
  let v: Json;
  try {
    v = json.parse(new TextDecoder().decode(bytes));
  } catch {
    return [];
  }
  const ops = Array.isArray(v) ? v : json.isObject(v) ? json.get(v, "ops") : undefined;
  return Array.isArray(ops) ? ops.filter((op) => Array.isArray(op)) : [];
}

function label(input: Row["in"]): string {
  const text = typeof input === "string" ? input : `hex ${input.hex}`;
  return JSON.stringify(text.length > 90 ? `${text.slice(0, 90)}…` : text);
}

describe("BlockOp from request text (Rust oracle)", () => {
  test("case count", () => {
    expect((rows as Row[]).length).toBe(357);
    expect((rows as Row[]).filter((row) => arrayFormOps(bytesOf(row.in)).length > 0).length).toBe(34);
  });

  for (const [i, row] of (rows as Row[]).entries()) {
    test(`${i}: ${label(row.in)}`, () => {
      const bytes = bytesOf(row.in);
      // `BlockOp.fromJson` reads struct-as-array ops by position, as serde does.
      // It gives the text reader's value for the op alone, or refuses where that reader refuses.
      for (const op of arrayFormOps(bytes)) {
        const want = vecAnswer(new TextEncoder().encode(json.stringify([op]))).ok;
        if (want === undefined) expect(() => BlockOp.fromJson(op)).toThrow(DeError);
        else expect(jsonText([BlockOp.toJson(BlockOp.fromJson(op))])).toBe(want);
      }
      const pick = SYNTAX_PATH.has(i) ? status : (o: Outcome): Outcome => o;
      expect(pick(vecAnswer(bytes))).toEqual(pick(rust(row.vec)));
      expect(pick(opsInAnswer(bytes))).toEqual(pick(rust(row.ops_in)));
    });
  }
});

describe("blockOpFromSerde", () => {
  /** Every Ok case: the text reader gives exactly what `BlockOp.fromJson` gives for the parsed value. */
  test("matches BlockOp.fromJson on the same input", () => {
    let checked = 0;
    for (const row of rows as Row[]) {
      if (row.vec.ok === undefined) continue;
      const bytes = bytesOf(row.in);
      const fromText = deserializeJson(bytes, VEC).map((op) => blockOpFromSerde(op));
      const values = json.parse(new TextDecoder().decode(bytes)) as Json[];
      const fromValue = values.map((v) => BlockOp.fromJson(v));
      expect(fromText.length).toBe(fromValue.length);
      for (const [k, op] of fromText.entries()) {
        const other = fromValue[k] as BlockOp;
        expect(Object.keys(op)).toEqual(Object.keys(other));
        expect(BlockOp.eq(op, other)).toBe(true);
        expect(jsonText(op)).toBe(jsonText(other));
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(40);
  });
});
