// Pure edits of a draft API spec for the API editor: every helper returns a new spec and keeps key order.
import { API_SCHEMA, emptyAudience, type ApiSpec, type Collection, type FieldSchema, type FieldType, type Rules } from "../../platform/types";

export const SLUG = /^[a-z][a-z0-9-]{1,40}$/;
export const NAME = /^[a-z][a-z0-9_-]{0,40}$/;

/** `Purchase requests` → `purchase-requests`. */
export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 41);
  return /^[a-z]/.test(s) ? s : `x-${s}`.replace(/-+$/, "");
}

export function newSpec(title: string, slug = slugify(title)): ApiSpec {
  return {
    schema: API_SCHEMA,
    slug,
    title,
    description: "",
    status: "draft",
    access: { read: { ...emptyAudience(), everyone: true }, write: { ...emptyAudience(), everyone: true } },
    collections: { items: { title: "Items", fields: { name: { type: "string", required: true } }, filters: [], search: ["name"], title_field: "name" } },
  };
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

function renameInRules(rules: Rules | undefined, from: string, to: string): Rules | undefined {
  if (!rules) return rules;
  return {
    ...rules,
    ...(rules.unique ? { unique: rules.unique.map((u) => ({ ...u, fields: u.fields.map((f) => (f === from ? to : f)) })) } : {}),
    ...(rules.immutable ? { immutable: rename(rules.immutable, from, to) } : {}),
  };
}

function dropFromRules(rules: Rules | undefined, name: string): Rules | undefined {
  if (!rules) return rules;
  return {
    ...rules,
    ...(rules.unique ? { unique: rules.unique.filter((u) => !u.fields.includes(name)) } : {}),
    ...(rules.immutable ? { immutable: drop(rules.immutable, name) } : {}),
  };
}

export function updateCollection(spec: ApiSpec, name: string, edit: (c: Collection) => Collection): ApiSpec {
  const c = spec.collections[name];
  if (!c) return spec;
  return { ...spec, collections: { ...spec.collections, [name]: edit(c) } };
}

export function addCollection(spec: ApiSpec): { spec: ApiSpec; name: string } {
  const name = freshName(spec.collections, "items");
  const c: Collection = { title: "Items", fields: { name: { type: "string", required: true } }, filters: [], search: ["name"], title_field: "name" };
  return { spec: { ...spec, collections: { ...spec.collections, [name]: c } }, name };
}

export function renameCollection(spec: ApiSpec, from: string, to: string): ApiSpec {
  return { ...spec, collections: renameKey(spec.collections, from, to) };
}

export function removeCollection(spec: ApiSpec, name: string): ApiSpec {
  const collections = { ...spec.collections };
  delete collections[name];
  return { ...spec, collections };
}

export function addField(c: Collection): { collection: Collection; name: string } {
  const name = freshName(c.fields, "field");
  return { collection: { ...c, fields: { ...c.fields, [name]: { type: "string" } } }, name };
}

/** Renames a field everywhere the collection names it: filters, search, title field and rules. */
export function renameField(c: Collection, from: string, to: string): Collection {
  if (from === to || !(from in c.fields) || to in c.fields) return c;
  const out: Collection = { ...c, fields: renameKey(c.fields, from, to) };
  if (c.filters) out.filters = rename(c.filters, from, to);
  if (c.search) out.search = rename(c.search, from, to);
  if (c.title_field === from) out.title_field = to;
  const rules = renameInRules(c.rules, from, to);
  if (rules) out.rules = rules;
  return out;
}

export function removeField(c: Collection, name: string): Collection {
  const fields = { ...c.fields };
  delete fields[name];
  const out: Collection = { ...c, fields };
  if (c.filters) out.filters = drop(c.filters, name);
  if (c.search) out.search = drop(c.search, name);
  if (c.title_field === name) delete out.title_field;
  const rules = dropFromRules(c.rules, name);
  if (rules) out.rules = rules;
  return out;
}

/** Changes a field's type, keeping only the keys that type takes. */
export function setFieldType(f: FieldSchema, type: FieldType): FieldSchema {
  const out: FieldSchema = { type };
  if (f.title) out.title = f.title;
  if (f.description) out.description = f.description;
  if (f.required) out.required = true;
  if (type === "enum") out.values = f.values ?? [];
  if (type === "ref") out.to = f.to ?? "";
  if (type === "array") out.items = f.items ?? { type: "string" };
  if (type === "object") out.fields = f.fields ?? {};
  if (f.default !== undefined && typeof f.default === "string" && f.default.startsWith("$")) {
    const keeps = (f.default === "$actor" && type === "person") || (f.default === "$now" && type === "datetime") || (f.default === "$today" && type === "date");
    if (keeps) out.default = f.default;
  }
  return out;
}

export function setField(c: Collection, name: string, f: FieldSchema): Collection {
  return { ...c, fields: { ...c.fields, [name]: f } };
}

const toggleIn = (list: string[] | undefined, name: string, on: boolean): string[] => {
  const rest = (list ?? []).filter((x) => x !== name);
  return on ? [...rest, name] : rest;
};

export const setFilter = (c: Collection, name: string, on: boolean): Collection => ({ ...c, filters: toggleIn(c.filters, name, on) });
export const setSearch = (c: Collection, name: string, on: boolean): Collection => ({ ...c, search: toggleIn(c.search, name, on) });

export function setImmutable(c: Collection, name: string, on: boolean): Collection {
  return { ...c, rules: { ...c.rules, immutable: toggleIn(c.rules?.immutable, name, on) } };
}

/** Is `name` alone a unique key of the collection? */
export const isUnique = (c: Collection, name: string): boolean =>
  (c.rules?.unique ?? []).some((u) => u.fields.length === 1 && u.fields[0] === name);

/** Turns the single-field unique key on `name` (named after it) on or off. */
export function setUnique(c: Collection, name: string, on: boolean): Collection {
  const rest = (c.rules?.unique ?? []).filter((u) => !(u.fields.length === 1 && u.fields[0] === name));
  const key = name.replace(/_/g, "-");
  const unique = on ? [...rest, { name: key, fields: [name] }] : rest;
  return { ...c, rules: { ...c.rules, unique } };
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
  else if (f.type === "json" || f.type === "array" || f.type === "object") {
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

/** Problems the editor can see before asking the server. */
export function localIssues(spec: ApiSpec): string[] {
  const out: string[] = [];
  if (!SLUG.test(spec.slug)) out.push("The slug needs 2-41 lowercase letters, digits or dashes, starting with a letter.");
  if (!spec.title.trim()) out.push("The API needs a title.");
  if (Object.keys(spec.collections).length === 0) out.push("Add at least one collection.");
  for (const [name, c] of Object.entries(spec.collections)) {
    if (!NAME.test(name)) out.push(`Collection name "${name}" must start with a letter and use lowercase letters, digits, - or _.`);
    if (Object.keys(c.fields).length === 0) out.push(`${name} has no fields.`);
    for (const [field, f] of Object.entries(c.fields)) {
      if (!NAME.test(field)) out.push(`${name}.${field}: field names start with a letter and use lowercase letters, digits, - or _.`);
      if (f.type === "enum" && (f.values ?? []).length === 0) out.push(`${name}.${field}: an enum needs at least one value.`);
      if (f.type === "ref" && !f.to) out.push(`${name}.${field}: pick what the reference points at.`);
      if (f.type === "enum" && typeof f.default === "string" && !(f.values ?? []).includes(f.default)) {
        out.push(`${name}.${field}: the default must be one of the values.`);
      }
    }
  }
  return out;
}
