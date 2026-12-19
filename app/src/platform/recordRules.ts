// A record form's rules, built from its collection's field schemas, and where the server's answers land on it.
// The server stays the source of truth.
// `record`, `check` and `limits` in `server/src/modules/platform/apis/values.ts` check every value.
// `keepRules`, `moves` and `uniqueRefusal` in `server/src/modules/platform/apis/records.ts`
// refuse a write by the API's rules.
// A field the schema marks required shows "Required" and must be filled.
// A boolean always goes as checked or not, so its checkbox stays "Optional".
import { ApiError } from "../api/client";
import type { FieldRule, FormRules } from "../ui";
import { type FormField, type RawValues, formFields } from "./fields";
import { recordFields } from "./formErrors";
import type { Collection, FieldSchema } from "./types";

type Rule = FieldRule<RawValues>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function jsonProblem(f: FieldSchema, text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "Enter valid JSON.";
  }
  return f.type === "array" && !Array.isArray(value) ? "Enter a JSON array, like [1, 2]." : null;
}

/** The rule for one field of the form. */
export function fieldRule(field: FormField, f: FieldSchema): Rule {
  const rule: Rule = { label: field.label, required: field.required && f.type !== "boolean" };
  switch (f.type) {
    case "string":
    case "text":
      if (f.max !== undefined) rule.maxLength = f.max;
      break;
    case "integer":
      rule.format = "integer";
      break;
    case "number":
      rule.check = (value) => (Number.isFinite(Number(trimmed(value))) ? null : "Enter a number.");
      break;
    case "enum":
      rule.check = (value) => ((f.values ?? []).includes(trimmed(value)) ? null : "Pick one of the options.");
      break;
    case "date":
      rule.check = (value) => (DAY.test(trimmed(value)) && !Number.isNaN(Date.parse(trimmed(value))) ? null : "Enter a date.");
      break;
    case "datetime":
      rule.check = (value) => (Number.isNaN(new Date(trimmed(value)).getTime()) ? "Enter a date and time." : null);
      break;
    case "ref":
      rule.format = "uuid";
      rule.message = "Pick a record.";
      break;
    case "person":
      rule.format = "uuid";
      rule.message = "Pick a person.";
      break;
    case "json":
    case "array":
      rule.check = (value) => jsonProblem(f, trimmed(value));
      break;
    default:
      break;
  }
  if ((f.type === "integer" || f.type === "number") && f.min !== undefined) rule.min = f.min;
  if ((f.type === "integer" || f.type === "number") && f.max !== undefined) rule.max = f.max;
  return rule;
}

/** The rules of a record form showing `only` (every field when not given), as `formFields` lists them. */
export function recordRules(collection: Collection, only?: readonly string[]): FormRules<RawValues> {
  const rules: Record<string, Rule> = {};
  for (const field of formFields(collection, only)) {
    const f = collection.fields[field.name];
    if (f) rules[field.name] = fieldRule(field, f);
  }
  return rules;
}

const withField = (error: ApiError, field: string, message: string) => new ApiError(error.status, error.code, error.message, "", { [field]: message });

/**
 * A failed record write with `fields` naming the form fields it is about.
 * A bad value's path comes in `error.fields` (`tags.1`, `ops.0.qty`) and lands on its field.
 * The 409 refusals name no field, so their message says which.
 * For an `immutable` or `invalid_transition` refusal, that is the field it names first;
 * for a `conflict`, it is the fields of the unique rule it names.
 */
export function recordFailure(error: unknown, collection: Collection): unknown {
  if (!(error instanceof ApiError)) return error;
  const known = (name: string | undefined) => (name && name in collection.fields ? name : null);
  if (Object.keys(error.fields).length > 0) return recordFields(error, known);
  if (error.code === "immutable" || error.code === "invalid_transition") {
    const field = known(error.message.split(" ")[0]);
    return field ? withField(error, field, error.message) : error;
  }
  if (error.code === "conflict") {
    const name = /^unique rule ([a-z0-9_]+):/.exec(error.message)?.[1];
    const rule = collection.rules?.unique?.find((u) => u.name === name);
    const field = known(rule?.fields[0]);
    if (!rule || !field) return error;
    const message = rule.fields.length === 1 ? "Another record already has this value." : `Another record already has these values of ${rule.fields.join(", ")}.`;
    return withField(error, field, message);
  }
  return error;
}
