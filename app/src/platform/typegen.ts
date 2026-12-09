// Live previews for the API editor: the TypeScript types and the OpenAPI paths a draft spec would generate, made on
// the client so they follow every keystroke. The server's `types.ts` / `openapi.json` are the source of truth once
// saved.
import type { ApiSpec, FieldKind, FieldSchema } from "./types";

/** `low-stock` → `LowStock`; a leading digit gets an `X` so the name stays an identifier. */
export function pascal(name: string): string {
  const out = name
    .split(/[-_]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
  return /^[A-Za-z]/.test(out) ? out : `X${out}`;
}

/** `requests` → `Request`, `entries` → `Entry`; anything else unchanged. */
export function singular(name: string): string {
  const p = pascal(name);
  if (p.endsWith("ies") && p.length > 4) return `${p.slice(0, -3)}y`;
  if (p.endsWith("s") && p.length > 2 && !p.endsWith("ss")) return p.slice(0, -1);
  return p;
}

const quote = (s: string) => JSON.stringify(s);
const ident = (s: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) ? s : quote(s));

/** A field's TypeScript type. */
export function tsType(f: FieldKind): string {
  switch (f.type) {
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "json":
      return "unknown";
    case "enum":
      return (f.values ?? []).length > 0 ? (f.values ?? []).map(quote).join(" | ") : "string";
    case "array":
      return `Array<${f.items ? tsType(f.items) : "unknown"}>`;
    default:
      return "string";
  }
}

type Mode = "item" | "new" | "patch";

const assigned = (f: FieldSchema) => f.type === "string" && f.sequence !== undefined;

function optional(f: FieldSchema, mode: Mode): boolean {
  if (mode === "item") return f.required !== true;
  if (mode === "patch") return true;
  return f.required !== true || f.default !== undefined || assigned(f);
}

function members(fields: Record<string, FieldSchema>, mode: Mode, indent: string): string {
  let out = "";
  for (const [name, f] of Object.entries(fields)) {
    if (mode !== "item" && assigned(f)) continue;
    const about = [f.title, f.description, assigned(f) ? "Assigned by the server." : ""].filter(Boolean).join(" — ").replaceAll("*/", "* /");
    if (about) out += `${indent}/** ${about} */\n`;
    const q = optional(f, mode) ? "?" : "";
    const nul = mode === "patch" && f.required !== true ? " | null" : "";
    out += `${indent}${ident(name)}${q}: ${tsType(f)}${nul};\n`;
  }
  return out;
}

const META = "  id: string;\n  created_at: string;\n  updated_at: string;\n  created_by: string | null;\n  updated_by: string | null;\n";

/** The record type of an API (`Task`), what creating one takes (`NewTask`) and what an update takes (`TaskPatch`). */
export function typesFor(slug: string, spec: ApiSpec): string {
  const t = singular(slug || "record");
  let out = `// ${spec.title || slug}: /api/v1/x/${slug}\n\n`;
  if (spec.description) out += `/** ${spec.description.replaceAll("*/", "* /").replace(/\n/g, " ")} */\n`;
  out += `export interface ${t} {\n${META}${members(spec.fields, "item", "  ")}}\n\n`;
  out += `export interface New${t} {\n${members(spec.fields, "new", "  ")}}\n\n`;
  out += `export interface ${t}Patch {\n${members(spec.fields, "patch", "  ")}}\n`;
  return out;
}

type Json = Record<string, unknown>;

/** A field as a JSON Schema. */
export function jsonSchema(f: FieldKind & { title?: string; description?: string; default?: unknown }): Json {
  const out: Json = {};
  switch (f.type) {
    case "integer":
      out.type = "integer";
      break;
    case "number":
      out.type = "number";
      break;
    case "boolean":
      out.type = "boolean";
      break;
    case "date":
      Object.assign(out, { type: "string", format: "date" });
      break;
    case "datetime":
      Object.assign(out, { type: "string", format: "date-time" });
      break;
    case "enum":
      Object.assign(out, { type: "string", enum: [...(f.values ?? [])] });
      break;
    case "ref":
    case "person":
      Object.assign(out, { type: "string", format: "uuid" });
      break;
    case "array":
      Object.assign(out, { type: "array", items: f.items ? jsonSchema(f.items) : {} });
      break;
    case "json":
      break;
    default:
      out.type = "string";
  }
  if (f.title) out.title = f.title;
  if (f.description) out.description = f.description;
  if (f.min !== undefined) out[f.type === "string" || f.type === "text" ? "minLength" : "minimum"] = f.min;
  if (f.max !== undefined) out[f.type === "string" || f.type === "text" ? "maxLength" : "maximum"] = f.max;
  if (f.default !== undefined && !String(f.default).startsWith("$")) out.default = f.default;
  return out;
}

function objectSchema(fields: Record<string, FieldSchema>, mode: Mode): Json {
  const properties: Json = {};
  const required: string[] = [];
  for (const [name, f] of Object.entries(fields)) {
    if (mode !== "item" && assigned(f)) continue;
    properties[name] = jsonSchema(f);
    if (!optional(f, mode)) required.push(name);
  }
  if (mode === "item") {
    for (const meta of ["updated_at", "created_at", "id"]) {
      properties[meta] = { type: "string", ...(meta === "id" ? { format: "uuid" } : { format: "date-time" }) };
      required.unshift(meta);
    }
    properties.created_by = { type: ["string", "null"], format: "uuid" };
    properties.updated_by = { type: ["string", "null"], format: "uuid" };
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}

const ok = (schema: Json, description = "OK") => ({ description, content: { "application/json": { schema } } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } };

const body = (schema: Json) => ({ required: true, content: { "application/json": { schema } } });

/** The OpenAPI document of a draft spec's generated routes. */
export function openapiFor(slug: string, spec: ApiSpec): Json {
  const t = singular(slug || "record");
  const schemas: Json = {
    [t]: objectSchema(spec.fields, "item"),
    [`New${t}`]: objectSchema(spec.fields, "new"),
    [`${t}Patch`]: objectSchema(spec.fields, "patch"),
  };
  const tags = [`x.${slug}`];
  const op = (verb: string, summary: string, rest: Json) => ({ operationId: `x.${slug}.${verb}`, tags, summary, ...rest });
  const page = ok({ type: "object", properties: { items: { type: "array", items: ref(t) }, next_cursor: { type: ["string", "null"] } } });
  const filters = Object.keys(spec.fields)
    .filter((f) => spec.fields[f]?.type !== "json" && spec.fields[f]?.type !== "array")
    .map((f) => ({ name: f, in: "query", schema: { type: "string" }, description: "Equals" }));
  const noDelete = spec.rules?.no_delete === true || spec.rules?.append_only === true;
  const base = `/api/v1/x/${slug}`;
  return {
    openapi: "3.1.0",
    info: { title: spec.title || slug, version: "1", ...(spec.description ? { description: spec.description } : {}) },
    paths: {
      [base]: {
        get: op("list", `List ${spec.title || slug}`, {
          parameters: [
            { name: "q", in: "query", schema: { type: "string" } },
            { name: "sort", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
            { name: "cursor", in: "query", schema: { type: "string" } },
            ...filters,
          ],
          responses: { 200: page },
        }),
        post: op("create", `Create a ${t}`, { requestBody: body(ref(`New${t}`)), responses: { 201: ok(ref(t), "Created") } }),
      },
      [`${base}/_query`]: {
        post: op("query", `Query ${spec.title || slug}`, {
          requestBody: body({ type: "object", properties: { where: { type: "array" }, q: { type: "string" }, sort: { type: "string" }, limit: { type: "integer" }, cursor: { type: "string" } } }),
          responses: { 200: page },
        }),
      },
      [`${base}/_batch`]: {
        post: op("batch", "Create, update and delete in one transaction", { requestBody: body({ type: "object", properties: { ops: { type: "array" } } }), responses: { 200: ok({ type: "object" }) } }),
      },
      [`${base}/{id}`]: {
        get: op("get", `Get a ${t}`, { parameters: [idParam], responses: { 200: ok(ref(t)) } }),
        ...(spec.rules?.append_only ? {} : { patch: op("update", `Update a ${t}`, { parameters: [idParam], requestBody: body(ref(`${t}Patch`)), responses: { 200: ok(ref(t)) } }) }),
        ...(noDelete ? {} : { delete: op("delete", `Delete a ${t}`, { parameters: [idParam], responses: { 204: { description: "Deleted" } } }) }),
      },
    },
    components: { schemas },
  };
}
