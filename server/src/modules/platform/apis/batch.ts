// Up to `max_ops` writes to one config API in one transaction.
//
// Errors are thrown (`OmzError`), as `?` returns them in Rust; `atOp` prefixes them with the op's index.

import { z } from "zod";

import { value as anyValue, audit, type Executor, OmzError, serde } from "../../../core/index.ts";
import { invalidInput } from "../error.ts";
import { type JsonMap, parseId, type Writer } from "./records.ts";
import { isMap, own, put, sortedKeys } from "./spec.ts";

const REF_PREFIX = "$ref:";

/** One write. A string `"$ref:<name>"` in a later op becomes the id of the record created with `ref: <name>`. */
export type BatchOp =
  | { op: "create"; data: JsonMap; ref?: string | undefined }
  | {
      op: "update";
      id: string;
      patch: JsonMap;
      /** Field values the stored record must have (null: is null). */
      expect?: JsonMap | undefined;
    }
  | { op: "delete"; id: string; expect?: JsonMap | undefined };

/** `POST /api/v1/x/<slug>/_batch`: up to 100 writes in one transaction, all or nothing. */
export interface BatchBody {
  ops: BatchOp[];
  /** Recorded in the audit entry of the batch. */
  note?: string | undefined;
}

export interface BatchResult {
  results: OpResult[];
}

export interface OpResult {
  op: string;
  /** The record after the op; null for a delete. */
  item: unknown;
}

/** `#[serde(default)] Option<T>`: missing or null is `None`. */
const opt = <T extends z.ZodType>(schema: T) => serde(schema.nullish(), { default: true });

/** `Map<String, Value>`: any JSON object, values as serde_json holds them; anything else `expected a map`. */
const map = () => z.record(z.string(), anyValue());

/**
 * `BatchOp` as serde reads it: internally tagged by `op`, snake_case variants, `deny_unknown_fields`.
 * Read it with core's serde layer; [`batchOp`] turns the result into a [`BatchOp`].
 */
export const BatchOpSchema = serde(
  z.discriminatedUnion("op", [
    z.object({ op: z.literal("create"), data: map(), ref: opt(z.string()) }).strict(),
    z.object({ op: z.literal("update"), id: z.string(), patch: map(), expect: opt(map()) }).strict(),
    z.object({ op: z.literal("delete"), id: z.string(), expect: opt(map()) }).strict(),
  ]),
  { name: "BatchOp", denyUnknownFields: true },
);

/** `BatchBody` as serde reads it (`deny_unknown_fields`); [`batchBody`] turns the result into a [`BatchBody`]. */
export const BatchBodySchema = serde(z.object({ ops: z.array(BatchOpSchema), note: opt(z.string()) }).strict(), {
  name: "BatchBody",
});

/** What [`BatchOpSchema`] read, as a [`BatchOp`]: `None`s (null) left out. */
export function batchOp(raw: z.output<typeof BatchOpSchema>): BatchOp {
  switch (raw.op) {
    case "create": {
      const op: BatchOp = { op: "create", data: raw.data };
      if (raw.ref !== undefined && raw.ref !== null) op.ref = raw.ref;
      return op;
    }
    case "update": {
      const op: BatchOp = { op: "update", id: raw.id, patch: raw.patch };
      if (raw.expect !== undefined && raw.expect !== null) op.expect = raw.expect;
      return op;
    }
    case "delete": {
      const op: BatchOp = { op: "delete", id: raw.id };
      if (raw.expect !== undefined && raw.expect !== null) op.expect = raw.expect;
      return op;
    }
  }
}

/** What [`BatchBodySchema`] read, as a [`BatchBody`]. */
export function batchBody(raw: z.output<typeof BatchBodySchema>): BatchBody {
  const out: BatchBody = { ops: raw.ops.map(batchOp) };
  if (raw.note !== undefined && raw.note !== null) out.note = raw.note;
  return out;
}

/** serde's output of a `BatchOp`: the `op` tag first, then the fields in declaration order, `None`s left out. */
export function serializeBatchOp(op: BatchOp): JsonMap {
  switch (op.op) {
    case "create": {
      const out: JsonMap = { op: "create", data: op.data };
      if (op.ref !== undefined) out["ref"] = op.ref;
      return out;
    }
    case "update": {
      const out: JsonMap = { op: "update", id: op.id, patch: op.patch };
      if (op.expect !== undefined) out["expect"] = op.expect;
      return out;
    }
    case "delete": {
      const out: JsonMap = { op: "delete", id: op.id };
      if (op.expect !== undefined) out["expect"] = op.expect;
      return out;
    }
  }
}

/** serde's output of a `BatchBody`. */
export function serializeBatchBody(body: BatchBody): JsonMap {
  const out: JsonMap = { ops: body.ops.map(serializeBatchOp) };
  if (body.note !== undefined) out["note"] = body.note;
  return out;
}

/** Runs every op in order on `conn` (a transaction), which the caller commits. */
export async function run(
  conn: Executor,
  writer: Writer,
  body: BatchBody,
  maxOps: number | bigint,
): Promise<BatchResult> {
  // `max_ops` is a `usize` read from a stored setting: compared and written exactly.
  if (body.ops.length === 0 || BigInt(body.ops.length) > BigInt(maxOps)) {
    throw invalidInput("ops", `must hold 1-${maxOps} ops`);
  }
  const count = body.ops.length;
  const refs = new Map<string, string>();
  const results: OpResult[] = [];
  for (const [i, given] of body.ops.entries()) {
    let op: BatchOp;
    try {
      op = resolve(given, refs);
    } catch (error) {
      throw atOp(i, OmzError.from(error));
    }
    try {
      results.push(await one(conn, writer, op, refs));
    } catch (error) {
      throw atOp(i, OmzError.from(error));
    }
  }
  const slug = writer.api.slug;
  await audit.record(conn, writer.actor, `x.${slug}.batch`, `x/${slug}`, { note: body.note ?? null, ops: count });
  return { results };
}

async function one(conn: Executor, writer: Writer, op: BatchOp, refs: Map<string, string>): Promise<OpResult> {
  switch (op.op) {
    case "create": {
      const item = await writer.create(conn, op.data);
      if (op.ref !== undefined) {
        const found = isMap(item) ? own(item, "id") : undefined;
        const id = typeof found === "string" ? found : "";
        const earlier = refs.has(op.ref);
        refs.set(op.ref, id);
        if (earlier) throw invalidInput("ref", "is used by an earlier create");
      }
      return { op: "create", item };
    }
    case "update": {
      const item = await writer.update(conn, parseId(op.id), op.patch, op.expect);
      return { op: "update", item };
    }
    case "delete":
      await writer.delete(conn, parseId(op.id), op.expect);
      return { op: "delete", item: null };
  }
}

/**
 * Replaces each `"$ref:<name>"` string in the op with its id.
 * Rust first converts the op with `to_value`.
 * It replaces refs in sorted key order, then calls `from_value`; the first unknown ref is named.
 * The round trip cannot fail because a string is only replaced by another string.
 */
export function resolve(op: BatchOp, refs: Map<string, string>): BatchOp {
  const value = replace(serializeBatchOp(op), refs) as JsonMap;
  const maps = (key: string): JsonMap | undefined => (own(value, key) as JsonMap | undefined) ?? undefined;
  switch (op.op) {
    case "create": {
      const out: BatchOp = { op: "create", data: maps("data") as JsonMap };
      if (op.ref !== undefined) out.ref = own(value, "ref") as string;
      return out;
    }
    case "update": {
      const out: BatchOp = { op: "update", id: own(value, "id") as string, patch: maps("patch") as JsonMap };
      if (op.expect !== undefined) out.expect = maps("expect");
      return out;
    }
    case "delete": {
      const out: BatchOp = { op: "delete", id: own(value, "id") as string };
      if (op.expect !== undefined) out.expect = maps("expect");
      return out;
    }
  }
}

// Walks the value as serde_json's `Value` does: object members in sorted key order; numbers (plain, `F64`, raw
// JSON) are kept as they are.
function replace(value: unknown, refs: Map<string, string>): unknown {
  if (typeof value === "string") {
    if (!value.startsWith(REF_PREFIX)) return value;
    const id = refs.get(value.slice(REF_PREFIX.length));
    if (id === undefined) throw invalidInput(value, "names no earlier create's ref");
    return id;
  }
  if (Array.isArray(value)) return value.map((item) => replace(item, refs));
  if (isMap(value)) {
    const out: JsonMap = {};
    for (const key of sortedKeys(value)) put(out, key, replace(value[key], refs));
    return out;
  }
  return value;
}

/** The error of op `i`, its message prefixed with `ops[i]: `. */
export function atOp(i: number, error: OmzError): OmzError {
  const message = `ops[${i}]: ${error.message}`;
  switch (error.kind) {
    case "domain":
      return OmzError.domain(error.domainStatus ?? 500, error.code ?? "internal_error", message, error.hint ?? "");
    case "invalid": {
      const fields: Record<string, string> = {};
      for (const [field, reason] of Object.entries(error.fields ?? {})) fields[`ops.${i}.${field}`] = reason;
      return OmzError.invalid(error.code ?? "invalid_body", message, fields);
    }
    case "bad_request":
      return OmzError.badRequest(error.code ?? "bad_request", message);
    default:
      return error;
  }
}
