// Attr checks without ProseMirror, so DocStatic runs them too: peers write raw Yjs that nobody validated, and every
// renderer reads attrs through nodeAttrs/markAttrs. Cases shared with docmodel: attr-cases.json.
import table from "./attr-specs.json";
import type { AttrSpec, AttrType } from "./spec";
import { urlAllowed } from "./url";

export type Attrs = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const RX = new Map<string, RegExp>();
const rx = (p: string): RegExp => RX.get(p) ?? RX.set(p, new RegExp(p)).get(p)!;

const inRange = (a: AttrSpec, n: number) => (a.min === undefined || n >= a.min) && (a.max === undefined || n <= a.max);
const str = (a: AttrSpec, v: unknown): v is string => typeof v === "string" && v.length <= (a.maxLength ?? Infinity) && (!a.pattern || rx(a.pattern).test(v));
const int = (a: AttrSpec, v: unknown) => Number.isInteger(v) && inRange(a, v as number);

const CHECKS: Record<AttrType, (a: AttrSpec, v: unknown) => boolean> = {
  string: str,
  url: (a, v) => str(a, v) && urlAllowed(v, a.schemes ?? [], !!a.relative),
  integer: int,
  number: (a, v) => typeof v === "number" && Number.isFinite(v) && inRange(a, v),
  integerArray: (a, v) => Array.isArray(v) && v.length <= (a.maxItems ?? Infinity) && v.every((x) => int(a, x)),
  enum: (a, v) => !!a.values?.includes(v as string),
  boolean: (_a, v) => typeof v === "boolean",
  uuid: (_a, v) => typeof v === "string" && UUID_RE.test(v),
  date: (_a, v) => typeof v === "string" && DATE_RE.test(v),
};

/** Undefined is never valid here: a missing attr takes its default. */
const valid = (a: AttrSpec, v: unknown): boolean => (v === null ? !!a.nullable : v !== undefined && CHECKS[a.type](a, v));

/** Null when `value` is valid for the attr, else a short reason. */
export function attrError(a: AttrSpec, value: unknown): string | null {
  if (value === null || value === undefined) return a.nullable ? null : `${a.name}: null not allowed`;
  return valid(a, value) ? null : `${a.name}: invalid ${a.type}`;
}

const clampTo = (a: AttrSpec, n: number) => Math.min(a.max ?? Infinity, Math.max(a.min ?? -Infinity, n));
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Repairable numbers: right kind, finite, only out of range (shared rule with docmodel; attr-cases.json `rule`). */
const CLAMPS: Partial<Record<AttrType, (a: AttrSpec, v: unknown) => unknown>> = {
  string: (a, v) => (a.lowercase && typeof v === "string" && str(a, v.toLowerCase()) ? v.toLowerCase() : undefined),
  integer: (a, v) => (Number.isInteger(v) ? clampTo(a, v as number) : undefined),
  number: (a, v) => (finite(v) ? clampTo(a, v) : undefined),
  integerArray: (a, v) => (Array.isArray(v) && v.length <= (a.maxItems ?? Infinity) && v.every(Number.isInteger) ? v.map((x: number) => clampTo(a, x)) : undefined),
};

/** `v` when valid; a finite number of the right kind clamped into range (a `lowercase` string lower-cased); anything
 * else the default. */
export function repairAttr(a: AttrSpec, v: unknown): unknown {
  if (valid(a, v)) return v;
  const clamped = CLAMPS[a.type]?.(a, v);
  return clamped === undefined ? a.default : clamped;
}

/** A row's type digit indexes this list (check.test.ts writes the rows from schema.json). */
export const TYPES = Object.keys(CHECKS) as AttrType[];
const num = (s?: string) => (s ? Number(s) : undefined);
const list = (yes: boolean, s?: string) => (yes && s ? s.split(" ") : undefined);

function defaultOf(type: AttrType, nullable: boolean, d = ""): unknown {
  if (nullable && !d) return null;
  if (type === "boolean") return d === "true";
  return type === "integer" || type === "number" ? Number(d) : d;
}

/** One attr-specs.json row: `name|type digit (+? nullable, +r relative)|default|values or schemes|pattern|maxLength|min|max|
 * maxItems|lengthEquals|l (lowercase)`. */
export function decodeSpec(row: string): AttrSpec {
  const [name, t, d, values, pattern, maxLength, min, max, maxItems, lengthEquals, lower] = row.split("|");
  const type = TYPES[Number(t![0])];
  const nullable = t!.includes("?");
  const spec = { name: name!, type: type!, default: defaultOf(type!, nullable, d), nullable, relative: t!.includes("r"), values: list(type === "enum", values), schemes: list(type === "url", values) };
  const items = { maxItems: num(maxItems), lengthEquals: lengthEquals || undefined, lowercase: lower ? true : undefined };
  return { ...spec, pattern: pattern || undefined, maxLength: num(maxLength), min: num(min), max: num(max), ...items };
}

const SPECS = table.specs.map(decodeSpec);

/** Each type's attr specs (indexes into `specs`), in schema.json order. */
export const decodeTypes = (types: Record<string, number[]>): Map<string, AttrSpec[]> =>
  new Map(Object.entries(types).map(([type, ix]) => [type, ix.map((i) => SPECS[i]!)]));

const NODES = decodeTypes(table.nodes);
const MARKS = decodeTypes(table.marks);

const isRecord = (v: unknown): v is Attrs => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Attrs, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** An array whose length is not its `lengthEquals` attr's value (colwidth: one width per spanned column). */
const lengthOff = (a: AttrSpec, o: Attrs): boolean =>
  !!a.lengthEquals && Array.isArray(own(o, a.name)) && (o[a.name] as unknown[]).length !== own(o, a.lengthEquals);

function exact(specs: AttrSpec[], src: Attrs): boolean {
  if (specs.some((a) => lengthOff(a, src))) return false;
  let n = 0;
  for (const k in src) if (Object.hasOwn(src, k)) n += 1;
  if (n !== specs.length) return false;
  for (const a of specs) if (!valid(a, own(src, a.name))) return false;
  return true;
}

/** `attrs` itself when it holds exactly the spec attrs, all valid (the live editor's case), else a clean copy. */
function clean(specs: AttrSpec[] = [], attrs: unknown): Attrs {
  const src = isRecord(attrs) ? attrs : {};
  if (exact(specs, src)) return src;
  const out: Attrs = {};
  for (const a of specs) out[a.name] = repairAttr(a, own(src, a.name));
  for (const a of specs) if (lengthOff(a, out)) out[a.name] = a.default;
  return out;
}

/** The type's spec attrs only, each valid, clamped or its default (an unknown type has none). */
export const nodeAttrs = (type: string, attrs: unknown): Attrs => clean(NODES.get(type), attrs);
export const markAttrs = (type: string, attrs: unknown): Attrs => clean(MARKS.get(type), attrs);
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
