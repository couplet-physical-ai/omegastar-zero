// Field rules: what a value must be before a form sends it.
// Each form's rules mirror the server's checks, so a person sees the problem on the field before the request goes out.
// The server stays the source of truth, and its `error.fields` answer lands on the same fields.
// A module keeps its rules in one file beside the form, with a comment naming the server function they mirror.
// For People, that file is `modules/people/rules.ts`.

/** A form's values by field name. `any` rather than `unknown`, so an interface without an index signature fits. */
export type FormValues = Record<string, any>;

/** Field name to the message about it. */
export type FieldErrors = Record<string, string>;

export type Format = "email" | "url" | "slug" | "hostname" | "uuid" | "date" | "integer";

export interface FieldRule<V extends FormValues = FormValues> {
  /** What messages call the field; defaults to the field's label, or its name in words. */
  label?: string;
  /**
   * A value is needed: text that is not blank, a list that is not empty, a checkbox that is checked. A function makes
   * it depend on the other values, as a password needed only when "Type it myself" is on.
   */
  required?: boolean | ((values: V) => boolean);
  /** The message when a required value is missing, instead of "<label> is required." */
  requiredMessage?: string;
  /** Text length in characters (code points), as the server counts them. */
  minLength?: number;
  maxLength?: number;
  /** Numeric range; the value may be a number or text that reads as one. */
  min?: number;
  max?: number;
  format?: Format;
  pattern?: RegExp;
  /** The message when `pattern` or `format` does not match. */
  message?: string;
  /** Any other check: a message when the value is wrong, otherwise nothing. Runs once the value is not empty. */
  check?: (value: unknown, values: V) => string | null | undefined;
}

export type FormRules<V extends FormValues = FormValues> = { readonly [K in keyof V & string]?: FieldRule<V> };

export const humanize = (name: string): string => {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Whether a value counts as not given. */
export function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

const chars = (text: string): number => [...text].length;

/**
 * An email address the server takes: one `@`, no spaces, something before it and a dot in the part after it,
 * at most 320 characters (`validateEmail` in `server/src/modules/people/validation.ts`).
 */
export function isEmail(text: string): boolean {
  if (text.length > 320 || /\s/.test(text) || text.split("@").length !== 2) return false;
  const [local = "", domain = ""] = text.split("@");
  return local !== "" && domain !== "" && domain.includes(".");
}

const FORMATS: Record<Format, { test: (text: string) => boolean; message: (label: string) => string }> = {
  email: { test: isEmail, message: () => "Enter an email address like name@example.com." },
  url: {
    test: (text) => {
      try {
        const url = new URL(text);
        return url.protocol === "https:" || url.protocol === "http:";
      } catch {
        return false;
      }
    },
    message: () => "Enter a full address that starts with https://.",
  },
  slug: { test: (text) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text), message: () => "Use lowercase letters, digits and single dashes." },
  hostname: {
    test: (text) => text.length <= 253 && /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/.test(text),
    message: () => "Enter a host name or an IP address, without https:// or a path.",
  },
  uuid: { test: (text) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text), message: (label) => `${label} must be an id.` },
  date: { test: (text) => /^\d{4}-\d{2}-\d{2}/.test(text) && !Number.isNaN(Date.parse(text)), message: () => "Enter a date." },
  integer: { test: (text) => /^-?\d+$/.test(text), message: () => "Enter a whole number." },
};

/** Whether `rule` needs a value, given every value of the form. */
export const isRequired = <V extends FormValues>(rule: FieldRule<V> | undefined, values: V): boolean =>
  typeof rule?.required === "function" ? rule.required(values) : rule?.required === true;

/** The message for one field's value, or null when it passes. */
export function checkField<V extends FormValues>(name: string, value: unknown, rule: FieldRule<V> | undefined, values: V, label?: string): string | null {
  if (!rule) return null;
  const called = rule.label ?? label ?? humanize(name);
  if (isEmpty(value)) {
    if (!isRequired(rule, values)) return null;
    if (rule.requiredMessage) return rule.requiredMessage;
    return typeof value === "boolean" ? `Check ${called.toLowerCase()} to go on.` : `${called} is required.`;
  }
  if (typeof value === "string") {
    const length = chars(value);
    if (rule.minLength !== undefined && length < rule.minLength) return `${called} needs at least ${rule.minLength} characters.`;
    if (rule.maxLength !== undefined && length > rule.maxLength) return `${called} can be at most ${rule.maxLength} characters.`;
    const text = value.trim();
    if (rule.format && !FORMATS[rule.format].test(text)) return rule.message ?? FORMATS[rule.format].message(called);
    if (rule.pattern && !rule.pattern.test(value)) return rule.message ?? `${called} is not in the right form.`;
  }
  if (rule.min !== undefined || rule.max !== undefined) {
    const number = typeof value === "number" ? value : Number(String(value).trim());
    if (Number.isNaN(number)) return `${called} must be a number.`;
    if (rule.min !== undefined && number < rule.min) return `${called} must be at least ${rule.min}.`;
    if (rule.max !== undefined && number > rule.max) return `${called} can be at most ${rule.max}.`;
  }
  return rule.check?.(value, values) ?? null;
}

/** Every field's message, in the order the rules name them; empty when the values pass. */
export function validate<V extends FormValues>(values: V, rules: FormRules<V> | undefined, labels: Readonly<Record<string, string>> = {}): FieldErrors {
  const errors: FieldErrors = {};
  for (const [name, rule] of Object.entries(rules ?? {}) as Array<[string, FieldRule<V> | undefined]>) {
    const message = checkField(name, values[name], rule, values, labels[name]);
    if (message) errors[name] = message;
  }
  return errors;
}
