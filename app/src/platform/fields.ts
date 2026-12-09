// Spec → form: which input each field type gets, its starting value, checking what was typed, and how a stored
// value reads in a table cell.
import type { Collection, FieldSchema } from "./types";

export type InputKind = "text" | "textarea" | "number" | "checkbox" | "date" | "datetime" | "select" | "json";

export interface FormField {
  name: string;
  label: string;
  input: InputKind;
  required: boolean;
  /** `select` choices; an optional select starts with an empty choice. */
  options?: string[];
  step?: number;
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  /** `ref`/`person`: what the id points at. */
  refTo?: string;
  help?: string;
}

/** What a form holds per field: text for every input except checkboxes. */
export type Raw = string | boolean;
export type RawValues = Record<string, Raw>;
export type FieldErrors = Record<string, string>;

export const humanize = (name: string): string => {
  const s = name.replace(/[_-]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export const fieldLabel = (name: string, f?: FieldSchema): string => f?.title ?? humanize(name);

const isJsonish = (f: FieldSchema) => f.type === "json" || f.type === "array" || f.type === "object";

function inputOf(f: FieldSchema): InputKind {
  switch (f.type) {
    case "text":
      return "textarea";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "checkbox";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "enum":
      return "select";
    case "json":
    case "array":
    case "object":
      return "json";
    default:
      return "text";
  }
}

/** One form field for a field schema. */
export function formField(name: string, f: FieldSchema): FormField {
  const input = inputOf(f);
  const out: FormField = { name, label: fieldLabel(name, f), input, required: f.required === true };
  if (f.description) out.help = f.description;
  if (input === "select") out.options = [...(f.values ?? [])];
  if (input === "number") {
    out.step = f.type === "integer" ? 1 : undefined;
    if (f.min !== undefined) out.min = f.min;
    if (f.max !== undefined) out.max = f.max;
  }
  if ((f.type === "string" || f.type === "text") && f.max !== undefined) out.maxLength = f.max;
  if (f.type === "string" && f.pattern) out.pattern = f.pattern;
  if (f.type === "ref") out.refTo = f.to ?? "";
  if (f.type === "person") out.refTo = "person";
  return out;
}

/** The form for a collection, in field order, limited to `only` (in that order) when given. */
export function formFields(collection: Collection, only?: readonly string[]): FormField[] {
  const names = only && only.length > 0 ? only.filter((n) => n in collection.fields) : Object.keys(collection.fields);
  return names.flatMap((name) => {
    const f = collection.fields[name];
    return f ? [formField(name, f)] : [];
  });
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDateTime = (d: Date) => `${day(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** A stored value as its input's text. */
export function toRaw(f: FieldSchema, v: unknown): Raw {
  if (f.type === "boolean") return v === true;
  if (v === null || v === undefined) return "";
  if (isJsonish(f)) return JSON.stringify(v, null, 2);
  if (f.type === "datetime") {
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? String(v) : localDateTime(d);
  }
  return String(v);
}

/** A new record's starting value: the default (`$today`, `$now`, `$actor` filled in), else empty. */
export function initialRaw(f: FieldSchema, now: Date, actorId: string | null): Raw {
  const d = f.default;
  if (d === "$today") return day(now);
  if (d === "$now") return localDateTime(now);
  if (d === "$actor") return actorId ?? "";
  return toRaw(f, d);
}

/** Every field's starting text: from `record` when editing, else the defaults. */
export function initialValues(
  collection: Collection,
  record: Record<string, unknown> | null,
  now: Date = new Date(),
  actorId: string | null = null,
): RawValues {
  const out: RawValues = {};
  for (const [name, f] of Object.entries(collection.fields)) {
    out[name] = record ? toRaw(f, record[name]) : initialRaw(f, now, actorId);
  }
  return out;
}

type Parsed = { value: unknown } | { error: string };

function parseNumber(f: FieldSchema, raw: string): Parsed {
  const n = Number(raw);
  if (!Number.isFinite(n)) return { error: "Enter a number" };
  if (f.type === "integer" && !Number.isInteger(n)) return { error: "Enter a whole number" };
  if (f.min !== undefined && n < f.min) return { error: `At least ${f.min}` };
  if (f.max !== undefined && n > f.max) return { error: `At most ${f.max}` };
  return { value: n };
}

function parseText(f: FieldSchema, raw: string): Parsed {
  if (f.max !== undefined && raw.length > f.max) return { error: `At most ${f.max} characters` };
  if (f.type === "string" && f.pattern) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(`^(?:${f.pattern})$`);
    } catch {
      re = null;
    }
    if (re && !re.test(raw)) return { error: "Does not match the expected format" };
  }
  return { value: raw };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseJson(f: FieldSchema, raw: string): Parsed {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { error: "Enter valid JSON" };
  }
  if (f.type === "array" && !Array.isArray(v)) return { error: "Enter a JSON array" };
  if (f.type === "object" && (typeof v !== "object" || v === null || Array.isArray(v))) {
    return { error: "Enter a JSON object" };
  }
  return { value: v };
}

/** One typed value, or why it is wrong. Empty text is handled by the caller. */
export function parseRaw(f: FieldSchema, raw: string): Parsed {
  switch (f.type) {
    case "integer":
    case "number":
      return parseNumber(f, raw);
    case "string":
    case "text":
      return parseText(f, raw);
    case "enum":
      return (f.values ?? []).includes(raw) ? { value: raw } : { error: "Pick one of the options" };
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? { value: raw } : { error: "Enter a date" };
    case "datetime": {
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? { error: "Enter a date and time" } : { value: d.toISOString() };
    }
    case "ref":
    case "person":
      return UUID.test(raw.trim()) ? { value: raw.trim() } : { error: "Enter an id" };
    case "json":
    case "array":
    case "object":
      return parseJson(f, raw);
    default:
      return { value: raw };
  }
}

export type FormMode = "create" | "edit";

/**
 * The body to send, or the per-field errors. Creating leaves empty fields out; editing sends them as null so the
 * stored value clears. Booleans always go as they are.
 */
export function parseForm(
  collection: Collection,
  raw: RawValues,
  mode: FormMode,
  only?: readonly string[],
): { values: Record<string, unknown>; errors: FieldErrors } {
  const values: Record<string, unknown> = {};
  const errors: FieldErrors = {};
  for (const field of formFields(collection, only)) {
    const f = collection.fields[field.name];
    if (!f) continue;
    const r = raw[field.name];
    if (typeof r === "boolean" || f.type === "boolean") {
      values[field.name] = r === true;
      continue;
    }
    const text = r ?? "";
    if (text.trim() === "") {
      if (field.required) errors[field.name] = "Required";
      else if (mode === "edit") values[field.name] = null;
      continue;
    }
    const parsed = parseRaw(f, text);
    if ("error" in parsed) errors[field.name] = parsed.error;
    else values[field.name] = parsed.value;
  }
  return { values, errors };
}

/** A stored value as one line of a table cell. */
export function formatCell(f: FieldSchema | undefined, v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (f?.type === "boolean") return v === true ? "Yes" : "No";
  if (f?.type === "datetime") {
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
