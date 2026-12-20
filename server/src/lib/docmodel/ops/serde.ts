// `BLOCK_OP_SCHEMA` validates request text read by core's JSON reader (`Json<OpsIn>` in the pages API).
// The same variants validate parsed values for `BlockOp.fromJson`.
// Both paths accept and refuse the same objects. Only the text path reads serde's sequence form (`["append"]`).
import { z } from "zod";
import { serde, value } from "../../../core/index.ts";
import * as json from "../json.ts";
import type { Json } from "../json.ts";
import { jsonMap } from "../model.ts";
import type { BlockOp } from "./mod.ts";

/**
 * `blocks: Option<Vec<Value>>` with `#[serde(default)]`: missing or `null` is `None`.
 * The `default` mark lets core's reader leave it out at the end of the sequence form, as serde does.
 */
const blocks = () => serde(z.array(value()).nullish(), { default: true });
/** `markdown: Option<String>` with `#[serde(default)]`. */
const markdown = () => serde(z.string().nullish(), { default: true });

/**
 * `BlockOp` uses `#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]`.
 * Its variants and fields follow declaration order. `attrs` uses the `Map<String, Value>` schema.
 */
function blockOpUnion<M extends z.ZodType>(attrs: M) {
  return z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("append"), blocks: blocks(), markdown: markdown() }),
    z.strictObject({ op: z.literal("insert_after"), block_id: z.string(), blocks: blocks(), markdown: markdown() }),
    z.strictObject({ op: z.literal("insert_before"), block_id: z.string(), blocks: blocks(), markdown: markdown() }),
    z.strictObject({ op: z.literal("replace"), block_id: z.string(), blocks: blocks(), markdown: markdown() }),
    z.strictObject({ op: z.literal("delete"), block_id: z.string() }),
    z.strictObject({ op: z.literal("set_attrs"), block_id: z.string(), attrs }),
    z.strictObject({ op: z.literal("replace_text"), block_id: z.string(), find: z.string(), replace: z.string() }),
  ]);
}

/** `BlockOp` read from request text. */
export const BLOCK_OP_SCHEMA = blockOpUnion(z.record(z.string(), value()));

let valueSchema: z.ZodType<z.output<typeof BLOCK_OP_SCHEMA>> | undefined;

/**
 * A `BlockOp` parsed with `serde_json::from_value` semantics.
 * It uses `BLOCK_OP_SCHEMA` variants with `attrs` as an object that keeps every key.
 * Boxed floats and raw big integers are numbers, not maps.
 */
export function blockOpValueSchema(): z.ZodType<z.output<typeof BLOCK_OP_SCHEMA>> {
  valueSchema ??= blockOpUnion(jsonMap());
  return valueSchema;
}

/** The field names of each variant in declaration order (the keys of a `BlockOp`, `op` first). */
const FIELDS: Readonly<Record<BlockOp["op"], readonly string[]>> = {
  append: ["blocks", "markdown"],
  insert_after: ["block_id", "blocks", "markdown"],
  insert_before: ["block_id", "blocks", "markdown"],
  replace: ["block_id", "blocks", "markdown"],
  delete: ["block_id"],
  set_attrs: ["block_id", "attrs"],
  replace_text: ["block_id", "find", "replace"],
};

/**
 * A value parsed with `BLOCK_OP_SCHEMA` represents a `BlockOp` with `op` first.
 * Present fields follow declaration order; `None` fields are absent, and values are deep-copied.
 */
export function blockOpFromSerde(parsed: z.output<typeof BLOCK_OP_SCHEMA>): BlockOp {
  const source = parsed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { op: parsed.op };
  for (const name of FIELDS[parsed.op]) {
    if (!Object.hasOwn(source, name)) continue;
    const v = source[name];
    if (v === undefined || v === null) continue;
    out[name] = json.clone(v as Json);
  }
  return out as unknown as BlockOp;
}
