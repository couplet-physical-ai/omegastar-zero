// Pure edits of a draft API spec for the API editor: every helper returns a new spec and keeps field order.
import type { ApiSpec, FieldSchema, FieldType, Rules } from "../../platform/types";

export const SLUG = /^[a-z][a-z0-9-]{0,29}$/;
export const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const RULE_NAME_MAX = 24;
const TEXT: ReadonlySet<FieldType> = new Set(["string", "text", "enum"]);

/** `Purchase requests` → `purchase-requests`. */
export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  return /^[a-z]/.test(s) ? s : `x-${s}`.slice(0, 30).replace(/-+$/, "");
}

export function newSpec(title: string): ApiSpec {
  return { title, description: "", fields: { name: { type: "string", required: true } }, search: ["name"], title_field: "name" };
}

/** `obj` with key `from` renamed to `to`, in place in the key order; unchanged when `to` is taken. */
export function renameKey<T>(obj: Record<string, T>, from: string, to: string): Record<string, T> {
  if (from === to || !(from in obj) || to in obj) return obj;
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k === from ? to : k, v]));
}

/** A name not yet in `taken`: `base`, `base_2`, `base_3`, … */
export function freshName(taken: Record<string, unknown>, base: string): string {
  if (!(base in taken)) return base;
  for (let i = 2; ; i++) if (!(`${base}_${i}` in taken)) return `${base}_${i}`;
}

const rename = (list: string[] | undefined, from: string, to: string) => list?.map((x) => (x === from ? to : x));
const drop = (list: string[] | undefined, name: string) => list?.filter((x) => x !== name);

function mapRules(rules: Rules | undefined, edit: { rename?: [string, string]; drop?: string }): Rules | undefined {
  if (!rules) return rules;
  const fix = (f: string) => (edit.rename && f === edit.rename[0] ? edit.rename[1] : f);
  const out: Rules = { ...rules };
  if (rules.unique) {
    out.unique = rules.unique.filter((u) => !edit.drop || !u.fields.includes(edit.drop)).map((u) => ({ ...u, fields: u.fields.map(fix) }));
  }
  if (rules.immutable) out.immutable = rules.immutable.filter((f) => f !== edit.drop).map(fix);
  if (rules.transitions) {
    out.transitions = Object.fromEntries(Object.entries(rules.transitions).filter(([f]) => f !== edit.drop).map(([f, t]) => [fix(f), t]));
  }
  return out;
}

export function addField(spec: ApiSpec): { spec: ApiSpec; name: string } {
  const name = freshName(spec.fields, "field");
  return { spec: { ...spec, fields: { ...spec.fields, [name]: { type: "string" } } }, name };
}

/**
 * Renames a field everywhere the spec names it. A field the server already stores carries `from` (its stored name),
 * so saving renames its column instead of dropping it and adding a new one.
 */
export function renameField(spec: ApiSpec, from: string, to: string, stored: ReadonlySet<string>): ApiSpec {
  const f = spec.fields[from];
  if (!f || from === to || to in spec.fields) return spec;
  const origin = f.from ?? (stored.has(from) ? from : undefined);
  const field: FieldSchema = { ...f };
  if (origin !== undefined && origin !== to) field.from = origin;
  else delete field.from;
  const out: ApiSpec = { ...spec, fields: renameKey({ ...spec.fields, [from]: field }, from, to) };
  if (spec.search) out.search = rename(spec.search, from, to);
  if (spec.title_field === from) out.title_field = to;
  const rules = mapRules(spec.rules, { rename: [from, to] });
  if (rules) out.rules = rules;
  return out;
}

export function removeField(spec: ApiSpec, name: string): ApiSpec {
  const fields = { ...spec.fields };
  delete fields[name];
  const out: ApiSpec = { ...spec, fields };
  if (spec.search) out.search = drop(spec.search, name);
  if (spec.title_field === name) delete out.title_field;
  const rules = mapRules(spec.rules, { drop: name });
  if (rules) out.rules = rules;
  return out;
}

/** Stored fields the spec no longer has, renames aside: saving must name them in `drop` to delete their data. */
export function dropsFor(spec: ApiSpec, stored: ReadonlySet<string>): string[] {
  const renamed = new Set(Object.values(spec.fields).flatMap((f) => (f.from ? [f.from] : [])));
  return [...stored].filter((name) => !(name in spec.fields) && !renamed.has(name));
}

/** The spec without `from` markers: they belong to the save that renames, not to the stored spec. */
export function stripFrom(spec: ApiSpec): ApiSpec {
  return { ...spec, fields: Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => { const g = { ...f }; delete g.from; return [k, g]; })) };
}

/** Changes a field's type, keeping only the keys that type takes. */
export function setFieldType(f: FieldSchema, type: FieldType): FieldSchema {
  const out: FieldSchema = { type };
  if (f.title) out.title = f.title;
  if (f.description) out.description = f.description;
  if (f.required) out.required = true;
  if (f.from) out.from = f.from;
  if (type === "enum") out.values = f.values ?? [];
  if (type === "ref") out.to = f.to ?? "";
  if (type === "array") out.items = f.items ?? { type: "string" };
  if (typeof f.default === "string" && f.default.startsWith("$")) {
    const keeps = (f.default === "$actor" && type === "person") || (f.default === "$now" && type === "datetime") || (f.default === "$today" && type === "date");
    if (keeps) out.default = f.default;
  }
  return out;
}

export function setField(spec: ApiSpec, name: string, f: FieldSchema): ApiSpec {
  return { ...spec, fields: { ...spec.fields, [name]: f } };
}

const toggleIn = (list: string[] | undefined, name: string, on: boolean): string[] => {
  const rest = (list ?? []).filter((x) => x !== name);
  return on ? [...rest, name] : rest;
};

export const canSearch = (f: FieldSchema | undefined): boolean => f !== undefined && TEXT.has(f.type);

export const setSearch = (spec: ApiSpec, name: string, on: boolean): ApiSpec => ({ ...spec, search: toggleIn(spec.search, name, on) });

export function setImmutable(spec: ApiSpec, name: string, on: boolean): ApiSpec {
  return { ...spec, rules: { ...spec.rules, immutable: toggleIn(spec.rules?.immutable, name, on) } };
}

/** Is `name` alone a unique key? */
export const isUnique = (spec: ApiSpec, name: string): boolean => (spec.rules?.unique ?? []).some((u) => u.fields.length === 1 && u.fields[0] === name);

/** Turns the single-field unique key on `name` (named after it) on or off. */
export function setUnique(spec: ApiSpec, name: string, on: boolean): ApiSpec {
  const rest = (spec.rules?.unique ?? []).filter((u) => !(u.fields.length === 1 && u.fields[0] === name));
  const unique = on ? [...rest, { name: name.slice(0, RULE_NAME_MAX), fields: [name] }] : rest;
  return { ...spec, rules: { ...spec.rules, unique } };
}

/** The default as the editor shows it: a literal as JSON text unless it is a plain string. */
export function defaultText(f: FieldSchema): string {
  if (f.default === undefined) return "";
  return typeof f.default === "string" ? f.default : JSON.stringify(f.default);
}

/** Reads the default the editor typed, by the field's type; empty clears it. */
export function parseDefault(f: FieldSchema, text: string): FieldSchema {
  const out = { ...f };
  const t = text.trim();
  if (t === "") {
    delete out.default;
    return out;
  }
  if (t.startsWith("$")) out.default = t;
  else if (f.type === "integer" || f.type === "number") out.default = Number.isFinite(Number(t)) ? Number(t) : t;
  else if (f.type === "boolean") out.default = t === "true";
  else if (f.type === "json" || f.type === "array") {
    try {
      out.default = JSON.parse(t);
    } catch {
      out.default = t;
    }
  } else out.default = text;
  return out;
}

/** `a, b ,c` → `["a","b","c"]`, blanks and duplicates dropped. */
export function parseList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(",")) {
    const v = part.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** Columns every stored record has, which no field may take (`META_COLUMNS` in `spec.ts`). */
export const META_COLUMNS: readonly string[] = ["id", "created_at", "updated_at", "created_by", "updated_by"];
export const MAX_FIELDS = 100;

/** Problems of the field list the editor can see before asking the server. */
export function fieldIssues(spec: ApiSpec): string[] {
  const out: string[] = [];
  const count = Object.keys(spec.fields).length;
  if (count === 0) out.push("Add at least one field.");
  if (count > MAX_FIELDS) out.push(`An API holds at most ${MAX_FIELDS} fields.`);
  for (const [name, f] of Object.entries(spec.fields)) {
    if (!NAME.test(name)) out.push(`${name}: field names start with a letter and use lowercase letters, digits or _.`);
    else if (META_COLUMNS.includes(name)) out.push(`${name}: every record already has this field; pick another name.`);
    if (f.type === "enum" && (f.values ?? []).length === 0) out.push(`${name}: an enum needs at least one value.`);
    if (f.type === "ref" && !f.to) out.push(`${name}: pick the API the reference points at.`);
    if (f.type === "enum" && typeof f.default === "string" && !(f.values ?? []).includes(f.default)) out.push(`${name}: the default must be one of the values.`);
  }
  return out;
}

/** Problems the editor can see before asking the server. */
export function localIssues(slug: string, spec: ApiSpec): string[] {
  const out: string[] = [];
  if (!SLUG.test(slug)) out.push("The slug needs 1-30 lowercase letters, digits or dashes, starting with a letter.");
  if (!spec.title.trim()) out.push("The API needs a title.");
  return [...out, ...fieldIssues(spec)];
}
