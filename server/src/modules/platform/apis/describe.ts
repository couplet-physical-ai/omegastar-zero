// A config API described in words and as TypeScript.
// Rust iterates `BTreeMap`s in sorted order; every map here is walked through `sortedKeys`.

import type { ApiSpec, Field, FieldKind, Transition } from "./spec.ts";
import { kindSequence, own, sortedKeys } from "./spec.ts";

function asciiUpper(c: string): string {
  return c >= "a" && c <= "z" ? c.toUpperCase() : c;
}

/** `purchase-requests` → `PurchaseRequests`. */
export function pascal(slug: string): string {
  return slug
    .split(/[-_]/)
    .map((part) => {
      const [first, ...rest] = [...part];
      return first === undefined ? "" : `${asciiUpper(first)}${rest.join("")}`;
    })
    .join("");
}

/** The API's rules in plain words, for agents reading the `OpenAPI` document and `types.ts`. */
export function rules(spec: ApiSpec): string {
  const r = spec.rules;
  const words: string[] = [];
  for (const unique of r.unique) {
    words.push(`unique ${unique.name} (${unique.fields.join(", ")})`);
  }
  if (r.immutable.length > 0) {
    words.push(`never changes once set: ${r.immutable.join(", ")}`);
  }
  for (const name of sortedKeys(r.transitions)) {
    const rule = own(r.transitions, name) as Transition;
    const moves: string[] = [];
    for (const from of sortedKeys(rule.allowed)) {
      for (const to of own(rule.allowed, from) ?? []) moves.push(`${from} → ${to}`);
    }
    const text = moves.length === 0 ? `${name} never moves` : `${name} moves only ${moves.join(", ")}`;
    if (rule.initial.length === 0) {
      words.push(text);
    } else {
      words.push(`${name} starts as ${rule.initial.join(" or ")}; ${text}`);
    }
  }
  if (r.append_only) {
    words.push("records are never updated or deleted");
  } else if (r.no_delete) {
    words.push("records are never deleted");
  }
  for (const name of sortedKeys(spec.fields)) {
    const sequence = kindSequence(own(spec.fields, name) as Field);
    if (sequence !== undefined) {
      words.push(`${name} is assigned by the server as ${sequence.format}`);
    }
  }
  return words.join("; ");
}

/** The TypeScript type of a field's values. */
function tsType(kind: FieldKind): string {
  switch (kind.type) {
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "json":
      return "unknown";
    case "enum":
      // serde_json's string text, which matches `JSON.stringify` for every Rust string.
      return kind.values.map((v) => JSON.stringify(v)).join(" | ");
    case "array":
      return `Array<${tsType(kind.items)}>`;
    case "string":
    case "text":
    case "date":
    case "datetime":
    case "ref":
    case "person":
      return "string";
  }
}

type Shape = "item" | "new" | "patch";

function members(spec: ApiSpec, shape: Shape): string {
  let out = "";
  for (const name of sortedKeys(spec.fields)) {
    const field = own(spec.fields, name) as Field;
    if (kindSequence(field) !== undefined && shape !== "item") continue;
    const ty = tsType(field);
    const hasDefault = field.default !== undefined && field.default !== null;
    let line: string;
    if (shape === "item") {
      line = field.required ? `${name}: ${ty};` : `${name}: ${ty} | null;`;
    } else if (shape === "new") {
      line = field.required && !hasDefault ? `${name}: ${ty};` : `${name}?: ${ty};`;
    } else {
      line = field.required ? `${name}?: ${ty};` : `${name}?: ${ty} | null;`;
    }
    out = `${out}${doc(field)}  ${line}\n`;
  }
  return out;
}

function doc(field: Field): string {
  const text = [field.title, field.description].filter((t): t is string => t !== undefined && t !== null);
  if (text.length === 0) return "";
  const joined = text.join(" — ").replaceAll("*/", "* /").replaceAll("\n", " ");
  return `  /** ${joined} */\n`;
}

/** `types.ts` of one API: the record, its create and patch bodies, a page and a batch op. */
export function typescript(slug: string, spec: ApiSpec): string {
  const name = pascal(slug);
  let about = `${spec.title} — ${spec.description}`;
  const words = rules(spec);
  if (words !== "") about = `${about} Rules: ${words}.`;
  about = about.replaceAll("*/", "* /").replaceAll("\n", " ");
  const item = members(spec, "item");
  const created = members(spec, "new");
  const patch = members(spec, "patch");
  return (
    `// Generated for the config API ${slug}. Do not edit.\n\n/** ${about} */\n` +
    `export interface ${name} {\n  id: string;\n  created_at: string;\n  updated_at: string;\n  ` +
    `created_by: string | null;\n  updated_by: string | null;\n${item}}\n\n` +
    `export interface New${name} {\n  id?: string;\n${created}}\n\n` +
    `export interface ${name}Patch {\n${patch}}\n\n` +
    `export interface ${name}Page {\n  items: ${name}[];\n  next_cursor: string | null;\n}\n\n` +
    `export type ${name}BatchOp =\n  | { op: "create"; data: New${name}; ref?: string }\n  ` +
    `| { op: "update"; id: string; patch: ${name}Patch; expect?: Partial<${name}> }\n  ` +
    `| { op: "delete"; id: string; expect?: Partial<${name}> };\n`
  );
}
