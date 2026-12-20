// The OpenAPI additions 0.3.0 names on top of v0.2.5 (golden/added-0.3.0.json, key "openapi").
// The checker accepts exactly these: each must be in the actual document, in the place the code puts it,
// and must not touch anything v0.2.5 has. Then it removes them and the rest is compared with the golden as before.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { asArray, asObject, asString, at as atPointer, isObject, pointer, type Json, type JsonObject } from "./json.ts";
import { canonicalModule, METHODS, reachableRefs } from "./openapi.ts";
import type { Finding } from "./report.ts";

export const ADDED_FILE = "added-0.3.0.json";

export interface AddedPath {
  path: string;
  operations: Record<string, string>;
}

export interface AddedProperty {
  schema: string;
  /** JSON pointer inside the schema to an inline object that holds the property; absent: the schema itself. */
  at?: string;
  name: string;
  member: number | null;
  required: boolean;
  required_after?: string | null;
}

export interface AddedParameter {
  operation: string;
  in: string;
  name: string;
  required: boolean;
  after: string | null;
}

export interface AddedModule {
  reason?: string;
  paths?: AddedPath[];
  schemas?: string[];
  tags?: { name: string; after: string | null }[];
  properties?: AddedProperty[];
  parameters?: AddedParameter[];
  responses?: Record<string, string[]>;
}

export interface OpenApiAdded {
  modules_added?: string[];
  modules: Record<string, AddedModule>;
}

/** The "openapi" key of golden/added-0.3.0.json, or undefined when the file or the key is not there. */
export function loadOpenApiAdded(goldenDir: string): OpenApiAdded | undefined {
  const file = join(goldenDir, ADDED_FILE);
  if (!existsSync(file)) return undefined;
  const value = (JSON.parse(readFileSync(file, "utf8")) as { openapi?: OpenApiAdded }).openapi;
  return value === undefined ? undefined : { ...value, modules: value.modules ?? {} };
}

/** Code-point order, the order utoipa's BTreeMaps (paths, schemas, properties, responses) serialize in. */
function before(a: string, b: string): boolean {
  return a < b;
}

/** The key sits in key order between its neighbours. */
function inKeyOrder(keys: string[], key: string): boolean {
  const i = keys.indexOf(key);
  const prev = keys[i - 1];
  const next = keys[i + 1];
  return (prev === undefined || before(prev, key)) && (next === undefined || before(key, next));
}

/** A copy that keeps key order (JSON round trip) and can be changed. */
function clone(doc: Json): Json {
  return JSON.parse(JSON.stringify(doc)) as Json;
}

function operationOf(doc: Json, key: string): JsonObject | undefined {
  const space = key.indexOf(" ");
  const item = asObject(asObject(asObject(doc).paths)[key.slice(space + 1)]);
  const op = item[key.slice(0, space).toLowerCase()];
  return isObject(op) ? op : undefined;
}

function holderOf(doc: Json, schema: string, member: number | null, inner?: string): JsonObject | undefined {
  const named = asObject(asObject(asObject(doc).components).schemas)[schema];
  const top = inner === undefined || named === undefined ? named : atPointer(named, inner);
  if (!isObject(top)) return undefined;
  if (member === null) return top;
  const part = asArray(top.allOf)[member];
  return isObject(part) ? part : undefined;
}

/** `/api/v1/<module>`: the first three segments of a path, the part a module owns. */
function pathPrefix(path: string): string {
  return path.split("/").slice(0, 4).join("/");
}

/** The document has a path under one of these prefixes (the module's part is in the document). */
function hasPrefix(paths: JsonObject, prefixes: Set<string>): boolean {
  return Object.keys(paths).some((key) => prefixes.has(pathPrefix(key)));
}

export interface Applied {
  /** The actual document without the named additions. */
  doc: Json;
  findings: Finding[];
  /** Named additions checked, and how many of them were found in place. */
  named: number;
  found: number;
}

/**
 * Checks every named addition in `actual` and removes it. `module`, when given, limits the presence checks
 * to that module's additions (a slice or a module's own fragment has no others); removal applies to all.
 */
export function applyOpenApiAdded(golden: Json, actual: Json, added: OpenApiAdded, module?: string): Applied {
  const doc = clone(actual);
  const findings: Finding[] = [];
  let named = 0;
  let found = 0;
  const scope = module === undefined ? undefined : canonicalModule(module);
  // Schemas a v0.2.5 request (body or parameter) reaches: an added property there must stay optional.
  const requestRoots: Json[] = [];
  for (const item of Object.values(asObject(asObject(golden).paths))) {
    for (const method of METHODS) {
      const op = asObject(asObject(item)[method]);
      if (op.requestBody !== undefined) requestRoots.push(op.requestBody);
      if (op.parameters !== undefined) requestRoots.push(op.parameters);
    }
  }
  const requests = reachableRefs(golden, requestRoots);
  const gPaths = asObject(asObject(golden).paths);
  const gSchemas = asObject(asObject(asObject(golden).components).schemas);
  const gTags = asArray(asObject(golden).tags).map((t) => asString(asObject(t).name));
  // Added tags leave the document only after every module is checked: a tag may follow another module's added tag.
  const addedTags = new Set<string>();

  for (const [id, mod] of Object.entries(added.modules)) {
    const checks = scope === undefined || canonicalModule(id) === scope;
    const fail = (what: string, field: string, message: string, ptr: string, extra: Partial<Finding> = {}): void => {
      if (checks) findings.push({ severity: "error", group: ["(named additions 0.3.0)", `${id} ${what}`], field, message, pointer: ptr, ...extra });
    };
    const tally = (ok: boolean): void => {
      if (!checks) return;
      named++;
      if (ok) found++;
    };

    const paths = asObject(asObject(doc).paths);
    // A module's additions are expected only where the document holds that module's part: a module
    // that is off (the default document has no tasks) has none. Its paths' prefixes tell whether its part is here;
    // a module that names no path is always expected. A named addition that is present is always checked.
    const prefixes = new Set((mod.paths ?? []).map((p) => pathPrefix(p.path)));
    const moduleHere = prefixes.size === 0 || hasPrefix(paths, prefixes);
    for (const p of mod.paths ?? []) {
      const ptr = pointer("/paths", p.path);
      if (!moduleHere && !Object.hasOwn(gPaths, p.path)) continue;
      let ok = true;
      if (Object.hasOwn(gPaths, p.path)) {
        fail(p.path, "path", "named as an addition, but v0.2.5 has this path", ptr);
        ok = false;
      } else if (!Object.hasOwn(paths, p.path)) {
        fail(p.path, "path", "named addition missing", ptr);
        ok = false;
      } else {
        const item = asObject(paths[p.path]);
        const ops: Record<string, string> = {};
        for (const method of METHODS) if (isObject(item[method])) ops[method] = asString(asObject(item[method]).operationId) ?? "";
        if (JSON.stringify(ops) !== JSON.stringify(p.operations)) {
          fail(p.path, "operations", "the path's operations are not the named ones", ptr, { golden: p.operations, actual: ops });
          ok = false;
        }
        if (!inKeyOrder(Object.keys(paths), p.path)) {
          fail(p.path, "place", "not in its place: paths are in key order", ptr);
          ok = false;
        }
      }
      tally(ok);
      if (!Object.hasOwn(gPaths, p.path)) delete paths[p.path];
    }

    const schemas = asObject(asObject(asObject(doc).components).schemas);
    for (const name of mod.schemas ?? []) {
      const ptr = pointer("/components/schemas", name);
      if (!moduleHere && !Object.hasOwn(schemas, name) && !Object.hasOwn(gSchemas, name)) continue;
      let ok = true;
      if (Object.hasOwn(gSchemas, name)) {
        fail(name, "schema", "named as an addition, but v0.2.5 has this schema", ptr);
        ok = false;
      } else if (!Object.hasOwn(schemas, name)) {
        fail(name, "schema", "named addition missing", ptr);
        ok = false;
      } else if (!inKeyOrder(Object.keys(schemas), name)) {
        fail(name, "place", "not in its place: schemas are in key order", ptr);
        ok = false;
      }
      tally(ok);
      if (!Object.hasOwn(gSchemas, name)) delete schemas[name];
    }

    for (const t of mod.tags ?? []) {
      const tags = asArray(asObject(doc).tags);
      const names = tags.map((tag) => asString(asObject(tag).name));
      const i = names.indexOf(t.name);
      if (!moduleHere && i < 0 && !gTags.includes(t.name)) continue;
      let ok = true;
      if (gTags.includes(t.name)) {
        fail(`tag ${t.name}`, "tag", "named as an addition, but v0.2.5 has this tag", "/tags");
        ok = false;
      } else if (i < 0) {
        fail(`tag ${t.name}`, "tag", "named addition missing", "/tags");
        ok = false;
      } else if ((i > 0 ? names[i - 1] : null) !== t.after) {
        fail(`tag ${t.name}`, "place", "not in its place", "/tags", { golden: t.after, actual: i > 0 ? names[i - 1] : null });
        ok = false;
      }
      tally(ok);
      if (i >= 0 && !gTags.includes(t.name)) addedTags.add(t.name);
    }

    // Required entries leave once every property is checked: an added entry may follow another added one.
    const leaving: [JsonObject, string][] = [];
    for (const p of mod.properties ?? []) {
      const base = pointer("/components/schemas", p.schema) + (p.at ?? "");
      const ptr = pointer(base, ...(p.member === null ? [] : ["allOf", p.member]), "properties", p.name);
      const holder = holderOf(doc, p.schema, p.member, p.at);
      const gHolder = holderOf(golden, p.schema, p.member, p.at);
      // A property is expected only where its schema is in the document (DocsPage is not in a document without docs).
      const parentHere = isObject(asObject(asObject(asObject(doc).components).schemas)[p.schema]);
      if (!parentHere && gHolder === undefined) continue;
      const props = asObject(holder?.properties);
      const required = asArray(holder?.required).map((r) => asString(r) ?? "");
      const at = required.indexOf(p.name);
      let ok = true;
      if (gHolder !== undefined && Object.hasOwn(asObject(gHolder.properties), p.name)) {
        fail(`${p.schema}.${p.name}`, "property", "named as an addition, but v0.2.5 has this property", ptr);
        ok = false;
      } else if (holder === undefined || !Object.hasOwn(props, p.name)) {
        fail(`${p.schema}.${p.name}`, "property", "named addition missing", ptr);
        ok = false;
      } else {
        if (!inKeyOrder(Object.keys(props), p.name)) {
          fail(`${p.schema}.${p.name}`, "place", "not in its place: properties are in key order", ptr);
          ok = false;
        }
        if (at >= 0 !== p.required) {
          fail(`${p.schema}.${p.name}`, "required", "required differs from the named addition", ptr, { golden: p.required, actual: at >= 0 });
          ok = false;
        } else if (at >= 0 && (at > 0 ? required[at - 1] : null) !== (p.required_after ?? null)) {
          fail(`${p.schema}.${p.name}`, "required place", "not in its place in required", ptr, { golden: p.required_after ?? null, actual: at > 0 ? required[at - 1] : null });
          ok = false;
        }
        if (at >= 0 && requests.has(pointer("/components/schemas", p.schema))) {
          fail(`${p.schema}.${p.name}`, "required", "an added property is required in a schema v0.2.5 requests use: their requests would fail", ptr);
          ok = false;
        }
      }
      tally(ok);
      if (holder !== undefined && !(gHolder !== undefined && Object.hasOwn(asObject(gHolder.properties), p.name))) {
        delete props[p.name];
        if (at >= 0) leaving.push([holder, p.name]);
      }
    }
    for (const [holder, name] of leaving) holder.required = asArray(holder.required).filter((one) => one !== name);

    for (const p of mod.parameters ?? []) {
      const op = operationOf(doc, p.operation);
      const gOp = operationOf(golden, p.operation);
      const key = `${p.in} ${p.name}`;
      const ptr = pointer("/paths", p.operation.slice(p.operation.indexOf(" ") + 1), p.operation.slice(0, p.operation.indexOf(" ")).toLowerCase(), "parameters");
      const params = asArray(op?.parameters).map(asObject);
      const keys = params.map((q) => `${asString(q.in) ?? "?"} ${asString(q.name) ?? "?"}`);
      const i = keys.indexOf(key);
      const inGolden = asArray(gOp?.parameters).some((q) => `${asString(asObject(q).in)} ${asString(asObject(q).name)}` === key);
      // Expected only where its operation is in the document (a v0.2.5 operation the actual lacks is the golden diff's finding).
      if (op === undefined && !inGolden) continue;
      let ok = true;
      if (inGolden) {
        fail(`${p.operation} ${key}`, "parameter", "named as an addition, but v0.2.5 has this parameter", ptr);
        ok = false;
      } else if (i < 0) {
        fail(`${p.operation} ${key}`, "parameter", "named addition missing", ptr);
        ok = false;
      } else {
        const required = params[i]?.required === true || p.in === "path";
        if (required || p.required) {
          fail(`${p.operation} ${key}`, "required", "an added parameter of an operation must be optional: existing calls would fail", ptr, { actual: required });
          ok = false;
        }
        if ((i > 0 ? keys[i - 1] : null) !== p.after) {
          fail(`${p.operation} ${key}`, "place", "not in its place", ptr, { golden: p.after, actual: i > 0 ? keys[i - 1] : null });
          ok = false;
        }
      }
      tally(ok);
      if (op !== undefined && i >= 0 && !inGolden) {
        params.splice(i, 1);
        op.parameters = params;
      }
    }

    for (const [key, codes] of Object.entries(mod.responses ?? {})) {
      const op = operationOf(doc, key);
      const gOp = operationOf(golden, key);
      const responses = asObject(op?.responses);
      // Expected only where its operation is in the document, like a parameter.
      if (op === undefined && gOp === undefined) continue;
      for (const code of codes) {
        const ptr = pointer("/paths", key.slice(key.indexOf(" ") + 1), key.slice(0, key.indexOf(" ")).toLowerCase(), "responses", code);
        const inGolden = Object.hasOwn(asObject(gOp?.responses), code);
        let ok = true;
        if (inGolden) {
          fail(`${key} ${code}`, "response", "named as an addition, but v0.2.5 has this response", ptr);
          ok = false;
        } else if (!Object.hasOwn(responses, code)) {
          fail(`${key} ${code}`, "response", "named addition missing", ptr);
          ok = false;
        } else if (!inKeyOrder(Object.keys(responses), code)) {
          fail(`${key} ${code}`, "place", "not in its place: responses are in key order", ptr);
          ok = false;
        }
        tally(ok);
        if (!inGolden) delete responses[code];
      }
    }
  }
  const tags = asArray(asObject(doc).tags);
  for (let k = tags.length - 1; k >= 0; k--) if (addedTags.has(asString(asObject(tags[k]).name) ?? "")) tags.splice(k, 1);
  return { doc, findings, named, found };
}
