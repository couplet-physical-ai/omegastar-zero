// Live previews for the API editor: the TypeScript types and the OpenAPI paths a draft spec would generate, made on
// the client so they follow every keystroke. The server's `types.ts` / `openapi.json` are the source of truth once
// saved.
import type { ApiSpec, Collection, FieldSchema } from "./types";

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
export function tsType(f: FieldSchema, indent = ""): string {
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
      return `Array<${f.items ? tsType(f.items, indent) : "unknown"}>`;
    case "object":
      return objectLiteral(f.fields ?? {}, "input", `${indent}  `);
    default:
      return "string";
  }
}

type Mode = "item" | "new" | "patch" | "input";

function optional(f: FieldSchema, mode: Mode): boolean {
  if (mode === "item") return f.required !== true;
  if (mode === "patch") return true;
  return f.required !== true || f.default !== undefined;
}

function members(fields: Record<string, FieldSchema>, mode: Mode, indent: string): string {
  let out = "";
  for (const [name, f] of Object.entries(fields)) {
    const about = [f.title, f.description].filter(Boolean).join(" — ").replaceAll("*/", "* /");
    if (about) out += `${indent}/** ${about} */\n`;
    const q = optional(f, mode) ? "?" : "";
    const nul = mode === "patch" && f.required !== true ? " | null" : "";
    out += `${indent}${ident(name)}${q}: ${tsType(f, indent)}${nul};\n`;
  }
  return out;
}

function objectLiteral(fields: Record<string, FieldSchema>, mode: Mode, indent: string): string {
  return `{\n${members(fields, mode, indent)}${indent.slice(2)}}`;
}

const META = "  id: string;\n  created_at: string;\n  updated_at: string;\n";

/** One interface per collection (`Task`, `NewTask`, `TaskPatch`) and the `Api` map the SDK's `useApi` takes. */
export function typesFor(spec: ApiSpec): string {
  let out = `// ${spec.title || spec.slug}: /api/v1/x/${spec.slug}\n\n`;
  const map: string[] = [];
  for (const [name, c] of Object.entries(spec.collections)) {
    const t = singular(name);
    if (c.title) out += `/** ${c.title.replaceAll("*/", "* /")} */\n`;
    out += `export interface ${t} {\n${META}${members(c.fields, "item", "  ")}}\n\n`;
    out += `export interface New${t} {\n${members(c.fields, "new", "  ")}}\n\n`;
    out += `export interface ${t}Patch {\n${members(c.fields, "patch", "  ")}}\n\n`;
    map.push(`  ${ident(name)}: { kind: "collection"; item: ${t}; new: New${t}; patch: ${t}Patch };`);
  }
  out += `export interface Api {\n${map.join("\n")}${map.length > 0 ? "\n" : ""}}\n`;
  return out;
}

type Json = Record<string, unknown>;

/** A field as a JSON Schema. */
export function jsonSchema(f: FieldSchema): Json {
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
    case "object":
      Object.assign(out, objectSchema(f.fields ?? {}, "input"));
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
  if (f.pattern) out.pattern = f.pattern;
  if (f.default !== undefined && !String(f.default).startsWith("$")) out.default = f.default;
  return out;
}

function objectSchema(fields: Record<string, FieldSchema>, mode: Mode): Json {
  const properties: Json = {};
  const required: string[] = [];
  for (const [name, f] of Object.entries(fields)) {
    properties[name] = jsonSchema(f);
    if (!optional(f, mode)) required.push(name);
  }
  if (mode === "item") {
    for (const meta of ["updated_at", "created_at", "id"]) {
      properties[meta] = { type: "string", ...(meta === "id" ? { format: "uuid" } : { format: "date-time" }) };
      required.unshift(meta);
    }
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}

const ok = (schema: Json, description = "OK") => ({ description, content: { "application/json": { schema } } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } };

function collectionPaths(slug: string, name: string, c: Collection, schemas: Json): Json {
  const t = singular(name);
  schemas[t] = objectSchema(c.fields, "item");
  schemas[`New${t}`] = objectSchema(c.fields, "new");
  schemas[`${t}Patch`] = objectSchema(c.fields, "patch");
  const tag = slug;
  const filters = (c.filters ?? []).map((f) => ({ name: f, in: "query", schema: { type: "string" } }));
  const list = {
    operationId: `${slug}.${name}.list`,
    tags: [tag],
    summary: `List ${c.title || name}`,
    parameters: [
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
      { name: "cursor", in: "query", schema: { type: "string" } },
      ...((c.search ?? []).length > 0 ? [{ name: "q", in: "query", schema: { type: "string" } }] : []),
      ...filters,
    ],
    responses: {
      200: ok({ type: "object", properties: { items: { type: "array", items: ref(t) }, next_cursor: { type: ["string", "null"] } } }),
    },
  };
  const create = {
    operationId: `${slug}.${name}.create`,
    tags: [tag],
    summary: `Create a ${t}`,
    requestBody: { required: true, content: { "application/json": { schema: ref(`New${t}`) } } },
    responses: { 201: ok(ref(t), "Created") },
  };
  const one = {
    get: { operationId: `${slug}.${name}.get`, tags: [tag], summary: `Get a ${t}`, parameters: [idParam], responses: { 200: ok(ref(t)) } },
    patch: {
      operationId: `${slug}.${name}.update`,
      tags: [tag],
      summary: `Update a ${t}`,
      parameters: [idParam],
      requestBody: { required: true, content: { "application/json": { schema: ref(`${t}Patch`) } } },
      responses: { 200: ok(ref(t)) },
    },
    ...(c.rules?.no_delete || c.rules?.append_only
      ? {}
      : { delete: { operationId: `${slug}.${name}.delete`, tags: [tag], summary: `Delete a ${t}`, parameters: [idParam], responses: { 204: { description: "Deleted" } } } }),
  };
  return {
    [`/api/v1/x/${slug}/${name}`]: { get: list, post: create },
    [`/api/v1/x/${slug}/${name}/{id}`]: one,
  };
}

/** The OpenAPI document of a draft spec's generated routes. */
export function openapiFor(spec: ApiSpec): Json {
  const schemas: Json = {};
  let paths: Json = {};
  for (const [name, c] of Object.entries(spec.collections)) {
    paths = { ...paths, ...collectionPaths(spec.slug, name, c, schemas) };
  }
  return {
    openapi: "3.1.0",
    info: { title: spec.title || spec.slug, version: "1", ...(spec.description ? { description: spec.description } : {}) },
    paths,
    components: { schemas },
  };
}
