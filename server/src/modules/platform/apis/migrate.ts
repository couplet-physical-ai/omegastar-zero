// A config API spec save can make these schema changes.
//
// `plan` returns Rust's `Result<Vec<Change>, Vec<Issue>>` as a `PlanResult` union.
// The `manage` caller keeps the result beside the stored spec instead of failing.
// Spec field maps are walked in sorted key order, matching Rust's `BTreeMap` iteration.

import { compareUtf8 } from "../../../core/index.ts";
import type { ApiSpec, Field, Issue, Unique } from "./spec.ts";
import { classPg, kindClass, quote, table } from "./spec.ts";

/**
 * One step of the schema change a spec save makes to the API's table.
 * Serialized as serde's internally tagged enum: `op` first, then the fields in declaration order.
 */
export type Change =
  | { op: "create_table" }
  | { op: "add_column"; field: string; column_type: string }
  | { op: "rename_column"; from: string; to: string }
  | { op: "drop_column"; field: string }
  | { op: "create_unique"; name: string; fields: string[] }
  | { op: "drop_unique"; name: string };

/** The Rust `Result<Vec<Change>, Vec<Issue>>` of [`plan`]. */
export type PlanResult = { ok: true; value: Change[] } | { ok: false; error: Issue[] };

/**
 * The `OpenAPI` component schema of `Change` (component name `Change`), exactly as the Rust
 * `#[derive(ToSchema)]` generates it, in its serialized key order.
 */
export function changeSchema(): Record<string, unknown> {
  const text = { type: "string" };
  return {
    oneOf: [
      { type: "object", required: ["op"], properties: { op: op("create_table") } },
      {
        type: "object",
        required: ["field", "column_type", "op"],
        properties: { column_type: text, field: text, op: op("add_column") },
      },
      {
        type: "object",
        required: ["from", "to", "op"],
        properties: { from: text, op: op("rename_column"), to: text },
      },
      { type: "object", required: ["field", "op"], properties: { field: text, op: op("drop_column") } },
      {
        type: "object",
        required: ["name", "fields", "op"],
        properties: { fields: { type: "array", items: text }, name: text, op: op("create_unique") },
      },
      { type: "object", required: ["name", "op"], properties: { name: text, op: op("drop_unique") } },
    ],
    description: "One step of the schema change a spec save makes to the API's table.",
  };
}

/** The schema of a variant's `op` tag. */
function op(name: string): Record<string, unknown> {
  return { type: "string", enum: [name] };
}

/** The DDL statement of this step on the table of `slug`. */
export function changeDdl(change: Change, slug: string): string {
  const tableName = table(slug);
  switch (change.op) {
    case "create_table":
      return (
        `CREATE TABLE ${tableName} (id uuid PRIMARY KEY, ` +
        "created_at timestamptz NOT NULL DEFAULT now(), " +
        "updated_at timestamptz NOT NULL DEFAULT now(), " +
        "created_by uuid, updated_by uuid)"
      );
    case "add_column":
      return `ALTER TABLE ${tableName} ADD COLUMN ${quote(change.field)} ${change.column_type}`;
    case "rename_column":
      return `ALTER TABLE ${tableName} RENAME COLUMN ${quote(change.from)} TO ${quote(change.to)}`;
    case "drop_column":
      return `ALTER TABLE ${tableName} DROP COLUMN ${quote(change.field)}`;
    case "create_unique": {
      const columns = change.fields.map((f) => quote(f));
      return `CREATE UNIQUE INDEX ${quote(indexName(slug, change.name))} ON ${tableName} (${columns.join(", ")})`;
    }
    case "drop_unique":
      return `DROP INDEX IF EXISTS omz.${quote(indexName(slug, change.name))}`;
  }
}

/** The index that holds the unique rule `rule` of `slug`; at most 58 characters. */
export function indexName(slug: string, rule: string): string {
  return `x_${slug.replaceAll("-", "_")}__${rule}`;
}

/** The field names of a spec in the sorted order the Rust `BTreeMap` iterates in. */
function fieldNames(spec: ApiSpec): string[] {
  return Object.keys(spec.fields).toSorted(compareUtf8);
}

/** `spec.fields.get(name)`: own entries only, so a name like `constructor` is never inherited. */
function fieldOf(spec: ApiSpec, name: string): Field | undefined {
  return Object.hasOwn(spec.fields, name) ? spec.fields[name] : undefined;
}

function hasField(spec: ApiSpec, name: string): boolean {
  return Object.hasOwn(spec.fields, name);
}

/** The Postgres column type of a field. */
function columnType(field: Field): string {
  return classPg(kindClass(field));
}

/**
 * The steps that take the table of `old` to `next`; with no `old` the table is created.
 * A stored field that `next` leaves out is dropped only when `drop` names it.
 * A new field with `from` renames that stored field. A column never changes its type.
 */
export function plan(old: ApiSpec | null | undefined, next: ApiSpec, drop: readonly string[]): PlanResult {
  if (old === null || old === undefined) {
    const changes: Change[] = [{ op: "create_table" }];
    for (const name of fieldNames(next)) {
      changes.push(add(name, columnType(next.fields[name] as Field)));
    }
    for (const unique of next.rules.unique) {
      changes.push(createUnique(unique));
    }
    return { ok: true, value: changes };
  }
  const issues: Issue[] = [];
  const moves = renames(old, next, issues);
  const drops: Change[] = [];
  for (const name of fieldNames(old)) {
    const field = old.fields[name] as Field;
    const moved = moves.some(([from]) => from === name);
    const now = fieldOf(next, name);
    if (now !== undefined) {
      if (kindClass(now) !== kindClass(field)) {
        issues.push(
          issue(
            `fields.${name}`,
            `changes the column type from ${columnType(field)} to ${columnType(now)}; add a new field instead`,
          ),
        );
      }
    } else if (moved) {
      // Renamed by a new field's `from`.
    } else if (drop.includes(name)) {
      drops.push({ op: "drop_column", field: name });
    } else {
      issues.push(issue(`fields.${name}`, "was removed; list it in drop to delete its column and its data"));
    }
  }
  drop.forEach((name, i) => {
    if (!hasField(old, name) || hasField(next, name)) {
      issues.push(issue(`drop[${i}]`, "must name a stored field the spec removes"));
    }
  });
  if (issues.length > 0) {
    return { ok: false, error: issues };
  }
  const renamedTo = new Set(moves.map(([, to]) => to));
  const changes = uniqueDrops(old, next, moves);
  for (const [from, to] of moves) {
    changes.push({ op: "rename_column", from, to });
  }
  changes.push(...drops);
  for (const name of fieldNames(next)) {
    if (!hasField(old, name) && !renamedTo.has(name)) {
      changes.push(add(name, columnType(next.fields[name] as Field)));
    }
  }
  changes.push(...uniqueCreates(old, next, moves));
  return { ok: true, value: changes };
}

function add(name: string, columnTypeName: string): Change {
  return { op: "add_column", field: name, column_type: columnTypeName };
}

function createUnique(unique: Unique): Change {
  return { op: "create_unique", name: unique.name, fields: [...unique.fields] };
}

function issue(path: string, reason: string): Issue {
  return { path, reason };
}

/** `[stored name, new name]` of every new field whose `from` names a stored field. */
function renames(old: ApiSpec, next: ApiSpec, issues: Issue[]): [string, string][] {
  const out: [string, string][] = [];
  for (const name of fieldNames(next)) {
    const field = next.fields[name] as Field;
    const from = field.from;
    if (from === undefined || from === null || hasField(old, name)) {
      continue;
    }
    const path = `fields.${name}.from`;
    const stored = fieldOf(old, from);
    if (stored === undefined) {
      issues.push(issue(path, "names no stored field"));
    } else if (hasField(next, from)) {
      issues.push(issue(path, "the spec still has that field; remove it to rename it"));
    } else if (kindClass(stored) !== kindClass(field)) {
      issues.push(issue(path, "a rename keeps the column type"));
    } else if (out.some(([f]) => f === from)) {
      issues.push(issue(path, "another field already renames it"));
    } else {
      out.push([from, name]);
    }
  }
  return out;
}

/** The rule as the stored table sees it, its fields renamed. */
function renamed(unique: Unique, moves: readonly [string, string][]): string[] {
  return unique.fields.map((f) => {
    const found = moves.find(([from]) => from === f);
    return found === undefined ? f : found[1];
  });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function uniqueDrops(old: ApiSpec, next: ApiSpec, moves: readonly [string, string][]): Change[] {
  return old.rules.unique
    .filter((u) => {
      const fields = renamed(u, moves);
      return !next.rules.unique.some((n) => n.name === u.name && sameList(n.fields, fields));
    })
    .map((u): Change => ({ op: "drop_unique", name: u.name }));
}

function uniqueCreates(old: ApiSpec, next: ApiSpec, moves: readonly [string, string][]): Change[] {
  return next.rules.unique
    .filter((n) => !old.rules.unique.some((u) => u.name === n.name && sameList(renamed(u, moves), n.fields)))
    .map(createUnique);
}
