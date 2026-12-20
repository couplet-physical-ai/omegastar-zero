// Repair's attr rule (docs-editor's, shared through `schema/attr-cases.json`): keep a value the editor accepts,
// clamp a finite number of the right kind into range, reset anything else to its default. Each change is noted.
import * as attrs from "../attrs.ts";
import { MAX_SAFE_F64 } from "../attrs.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { AttrType } from "../schema.ts";
import type { AttrSpec } from "../schema.ts";
import { Found, LOWERED, stripNul } from "./tally.ts";
import type { Count } from "./tally.ts";

/** What cleaning did with one given value. */
export type Clean =
  | { kind: "Kept"; value: Json }
  /** A finite number of the attr's kind outside `[min, max]`, clamped to the nearest bound. */
  | { kind: "Clamped"; value: Json }
  /** Out of the attr's rule: its default (a refused URL: null). */
  | { kind: "Reset"; value: Json }
  /** Put in its stored form (a person id lowercased), then kept. */
  | { kind: "Lowered"; value: Json };
export const Clean = {
  Kept: (value: Json): Clean => ({ kind: "Kept", value }),
  Clamped: (value: Json): Clean => ({ kind: "Clamped", value }),
  Reset: (value: Json): Clean => ({ kind: "Reset", value }),
  Lowered: (value: Json): Clean => ({ kind: "Lowered", value }),
};

/** The repair rule for one value; never returns a value `attrs.check` would refuse. */
export function clean(spec: AttrSpec, value: Json): Clean {
  if (isNumeric(spec.kind) && value !== null && !attrs.passes(spec, value)) {
    const c = clamped(spec, value);
    return c === undefined ? Clean.Reset(json.clone(spec.default)) : Clean.Clamped(c);
  }
  const [v, lowered] = attrs.canonical(spec, value);
  const checked = attrs.check(spec, v);
  switch (checked.kind) {
    case "Ok":
      return lowered ? Clean.Lowered(checked.value) : Clean.Kept(checked.value);
    case "Sanitized":
      return Clean.Reset(checked.value);
    default:
      return Clean.Reset(json.clone(spec.default));
  }
}

/** Keeps declared attrs with acceptable values, clamps or resets the rest; undeclared attrs are dropped. */
export function cleanAttrs(specs: readonly AttrSpec[], given: JsonObject): JsonObject {
  return cleanAttrsNoted(specs, given, new Found());
}

/** `cleanAttrs`, noting each attr it clamped or reset and the U+0000 it removed in `found`. */
export function cleanAttrsNoted(specs: readonly AttrSpec[], given: JsonObject, found: Found): JsonObject {
  const out: JsonObject = {};
  for (const spec of specs) {
    const g = json.get(given, spec.name);
    const v = g === undefined ? json.clone(spec.default) : cleanOne(spec, g, found);
    json.set(out, spec.name, v);
  }
  resetWrongLengths(specs, out, found);
  return out;
}

/**
 * An array whose length differs from its `lengthEquals` attr, read after that attr is clamped, resets to the default.
 * The reset is noted once, as in the editor's `nodeAttrs`.
 */
function resetWrongLengths(specs: readonly AttrSpec[], out: JsonObject, found: Found): void {
  for (const spec of specs) {
    if (!attrs.wrongLength(spec, out)) continue;
    const noted = found.reset.find(([a]) => a === spec.name);
    if (noted !== undefined) noted[1] = "reset";
    else found.reset.push([spec.name, "reset"]);
    json.set(out, spec.name, json.clone(spec.default));
  }
}

/** Scratch counter for `cleanOne` (reset before each use; never held across calls). */
const REMOVED: Count = { value: 0 };

function cleanOne(spec: AttrSpec, v: Json, found: Found): Json {
  REMOVED.value = 0;
  const w = withoutNul(spec, v, REMOVED);
  found.nul += REMOVED.value;
  const c = clean(spec, w);
  switch (c.kind) {
    case "Kept":
      return c.value;
    case "Clamped":
      return found.note(spec.name, "clamped", c.value);
    case "Reset":
      return found.note(spec.name, "reset", c.value);
    case "Lowered":
      return found.note(spec.name, LOWERED, c.value);
  }
}

/** A string value without U+0000 (PostgreSQL cannot store it). A URL keeps it, so the URL rule refuses it whole. */
function withoutNul(spec: AttrSpec, v: Json, removed: Count): Json {
  if (typeof v === "string" && spec.kind !== AttrType.Url && v.includes("\0")) {
    return stripNul(v, removed);
  }
  return v;
}

function isNumeric(kind: AttrType): boolean {
  return kind === AttrType.Integer || kind === AttrType.Number || kind === AttrType.IntegerArray;
}

/**
 * Returns the nearest in-range value for a finite number of the attr's kind.
 * For integer arrays, clamps each item. Returns `undefined` for a wrong type or a non-integer where required.
 */
function clamped(spec: AttrSpec, v: Json): Json | undefined {
  let out: Json;
  switch (spec.kind) {
    case AttrType.Integer: {
      const c = clampInteger(spec, v);
      if (c === undefined) return undefined;
      out = c;
      break;
    }
    case AttrType.Number: {
      const n = json.asF64(v);
      if (n === undefined) return undefined;
      out = number(Math.min(Math.max(n, lo(spec, -Number.MAX_VALUE)), hi(spec, Number.MAX_VALUE)));
      break;
    }
    case AttrType.IntegerArray: {
      if (!Array.isArray(v)) return undefined;
      const items: Json[] = [];
      for (const x of v) {
        const c = clampInteger(spec, x);
        if (c === undefined) return undefined;
        items.push(c);
      }
      out = items;
      break;
    }
    default:
      return undefined;
  }
  return attrs.passes(spec, out) ? out : undefined;
}

/** An integral number moved into `[min, max]` and into JS's safe integers. */
function clampInteger(spec: AttrSpec, v: Json): Json | undefined {
  const n = json.asF64(v);
  if (n === undefined || !Number.isInteger(n)) return undefined;
  const safe = MAX_SAFE_F64;
  return number(Math.min(Math.max(n, lo(spec, -safe)), hi(spec, safe)));
}

function lo(spec: AttrSpec, floor: number): number {
  return spec.min === undefined ? floor : Math.max(spec.min, floor);
}

function hi(spec: AttrSpec, ceiling: number): number {
  return spec.max === undefined ? ceiling : Math.min(spec.max, ceiling);
}

/** A whole number as a JSON integer (what JS writes for it), anything else as a float. */
function number(n: number): Json {
  if (Number.isInteger(n) && Math.abs(n) <= MAX_SAFE_F64) return n === 0 ? 0 : n;
  return json.fromF64(n) ?? null;
}
