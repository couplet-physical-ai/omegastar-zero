// OpenAPI 3.x diff: paths, methods and every operation field, schemas compared structurally,
// optionally restricted to one module's slice.

import { unescape } from "@swaggerexpert/json-pointer";

import { asArray, asObject, asString, deepEqual, isObject, pointer, show, type Json, type JsonObject } from "./json.ts";
import type { Finding, Section } from "./report.ts";
import { newSection } from "./report.ts";
import { resolveRef, SchemaComparator, TEXT_KEYS, type RawDiff } from "./schema.ts";

export const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

// Module ownership
//
// Built-in operations use `operationId = "<prefix>.<verb>"`.
// This matches `operation_id` in utoipa v0.2.5.
// Usually, the prefix is the module id. Exceptions:
//
//   access: IDs access.*, auth.*, keys.*, and me.*.
//     Paths: /api/auth/*, /api/me*, /api/keys*, and /api/v1/access/*.
//   passwords: IDs passwords.*. Paths: /api/v1/passwords/*.
//   setup: IDs setup.* and server.*. Paths: /api/setup/* and /api/v1/server/*.
//
//   platform: IDs platform.* and generated config APIs x.<slug>.*. Paths: /api/v1/x/<slug>*.
//   services: IDs services.* and each installed service module's <id>.*. Paths: /api/v1/<id>/*.
//   chat: IDs chat.*. Paths: /api/v1/chat-*.
//
// Operations without an operationId are assigned by their path prefix.
// `--module <id>` includes operations owned by that id and operationIds starting with `<id>.`.
// Thus, `--module hello` selects one service module.
// `--module x.parity_sample` selects one config API.

export const BUILTIN_MODULES = [
  "access",
  "chat",
  "connections",
  "docs",
  "erp",
  "mcp",
  "meet",
  "mentions",
  "notify",
  "passwords",
  "people",
  "platform",
  "proxmox",
  "services",
  "setup",
  "sign",
  "tasks",
  "ui",
] as const;

const PREFIX_OWNER: Record<string, string> = {
  ...Object.fromEntries(BUILTIN_MODULES.map((m) => [m, m])),
  auth: "access",
  keys: "access",
  me: "access",
  server: "setup",
  x: "platform",
};

/** Crate names and their short forms map to the module id they register. */
export const MODULE_ALIASES: Record<string, string> = {
  identity: "access",
  vault: "passwords",
};

const PATH_OWNER: [string, string][] = [
  ["/api/auth/", "access"],
  ["/api/auth", "access"],
  ["/api/me/", "access"],
  ["/api/me", "access"],
  ["/api/keys/", "access"],
  ["/api/keys", "access"],
  ["/api/setup/", "setup"],
  ["/api/v1/server/", "setup"],
  ["/api/v1/server", "setup"],
  ["/api/v1/chat-", "chat"],
  ["/api/v1/x/", "platform"],
];

export function canonicalModule(id: string): string {
  const bare = id.startsWith("omz-") ? id.slice(4) : id;
  return MODULE_ALIASES[bare] ?? bare;
}

/** The module that owns an operation (see the table above). */
export function ownerOf(operationId: string | undefined, path: string): string | undefined {
  if (operationId !== undefined && operationId.includes(".")) {
    const head = operationId.slice(0, operationId.indexOf("."));
    return PREFIX_OWNER[head] ?? "services";
  }
  if (operationId !== undefined && PREFIX_OWNER[operationId] !== undefined) return PREFIX_OWNER[operationId];
  for (const [prefix, owner] of PATH_OWNER) {
    if (path === prefix || path.startsWith(prefix)) return owner;
  }
  const m = /^\/api\/v1\/([^/]+)/.exec(path);
  if (m?.[1] !== undefined) return PREFIX_OWNER[m[1]] ?? "services";
  return undefined;
}

export function inModule(module: string, operationId: string | undefined, path: string): boolean {
  const id = canonicalModule(module);
  if (operationId !== undefined && operationId.startsWith(`${module}.`)) return true;
  if (operationId === undefined && (path === `/api/v1/${module}` || path.startsWith(`/api/v1/${module}/`))) return true;
  return ownerOf(operationId, path) === id;
}


export interface Operation {
  path: string;
  method: string;
  id?: string;
  op: JsonObject;
  item: JsonObject;
  /** Physical pointers of the path item and the operation. */
  itemAt: string;
  at: string;
}

export function operations(doc: Json, module?: string): Operation[] {
  const out: Operation[] = [];
  const paths = asObject(asObject(doc).paths);
  for (const path of Object.keys(paths)) {
    const pathAt = pointer("/paths", path);
    const r = resolveRef(doc, paths[path] ?? null, pathAt);
    const item = asObject(r.node);
    for (const method of METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      const id = asString(op.operationId);
      if (module !== undefined && !inModule(module, id, path)) continue;
      out.push({ path, method, ...(id !== undefined ? { id } : {}), op, item, itemAt: r.at, at: pointer(r.at, method) });
    }
  }
  return out;
}

function opKey(o: { path: string; method: string }): string {
  return `${o.method.toUpperCase()} ${o.path}`;
}

function template(path: string): string {
  return path.replace(/\{[^}]*\}/g, "{}");
}

/** Every local $ref reachable from `roots`, transitively, as pointers without the leading '#'. */
export function reachableRefs(doc: Json, roots: Json[]): Set<string> {
  const seen = new Set<string>();
  const stack: Json[] = [...roots];
  const visited = new Set<object>();
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      if (visited.has(node)) continue;
      visited.add(node);
      stack.push(...node);
    } else if (isObject(node)) {
      if (visited.has(node)) continue;
      visited.add(node);
      const ref = node.$ref;
      if (typeof ref === "string" && ref.startsWith("#")) {
        const ptr = ref.slice(1);
        if (!seen.has(ptr)) {
          seen.add(ptr);
          const parts = ptr.split("/");
          const target = parts.length >= 4 ? asObject(asObject(asObject(doc).components)[unescape(parts[2] ?? "")])[unescape(parts[3] ?? "")] : undefined;
          if (target !== undefined) stack.push(target);
        }
      }
      for (const value of Object.values(node)) stack.push(value);
    }
  }
  return seen;
}

/** `/components/<kind>/<name>` of a pointer inside components, else undefined. */
function componentOf(ptr: string): { base: string; rest: string } | undefined {
  const m = /^(\/components\/[^/]+\/[^/]+)(.*)$/.exec(ptr);
  return m ? { base: m[1] ?? "", rest: m[2] ?? "" } : undefined;
}

export interface OpenApiOptions {
  module?: string;
  /** Label of the actual source and of the golden file, for the section title. */
  actualLabel: string;
  goldenLabel: string;
  /** Modules new since v0.2.5 (golden/added-0.3.0.json): a slice of one selects no v0.2.5 operation. */
  newModules?: string[];
}

class Diff {
  readonly findings: Finding[] = [];
  readonly cmp: SchemaComparator;
  private readonly shared = new Map<string, Finding>();

  constructor(
    readonly golden: Json,
    readonly actual: Json,
    readonly options: OpenApiOptions,
  ) {
    this.cmp = new SchemaComparator(golden, actual);
  }

  severity(kind: RawDiff["kind"]): Finding["severity"] {
    if (kind === "error") return "error";
    // Prose (summaries, descriptions, titles, examples) is binding: agents read it and the CLI's
    // generated commands and help come from it.
    if (kind === "text") return "error";
    return "warning";
  }

  add(f: Finding): void {
    this.findings.push(f);
  }

  /** Records value differences, grouping those that live inside shared components. */
  raws(group: string[], label: string, logical: string, raws: RawDiff[], context: string, downgrade = false): void {
    for (const raw of raws) {
      const severity = downgrade ? "warning" : this.severity(raw.kind);
      const g = componentOf(raw.goldenAt);
      const a = componentOf(raw.actualAt);
      const values = {
        ...(raw.message !== undefined ? { message: raw.message } : {}),
        ...(raw.golden !== undefined ? { golden: raw.golden } : {}),
        ...(raw.actual !== undefined ? { actual: raw.actual } : {}),
        ...(raw.absent !== undefined ? { absent: raw.absent } : {}),
      };
      if (g && a && !downgrade) {
        const key = `${raw.goldenAt}|${raw.actualAt}|${raw.kind}|${raw.message ?? ""}|${show(raw.golden)}|${show(raw.actual)}`;
        const seen = this.shared.get(key);
        if (seen) {
          if (!seen.also?.includes(context)) seen.also?.push(context);
          continue;
        }
        const heading = g.base === a.base ? `#${g.base}` : `#${g.base} ↔ actual #${a.base}`;
        const f: Finding = {
          severity,
          group: ["components", heading],
          field: g.rest === "" ? "(schema)" : g.rest,
          pointer: raw.goldenAt,
          goldenAt: raw.goldenAt,
          actualAt: raw.actualAt,
          also: [context],
          ...values,
        };
        this.shared.set(key, f);
        this.add(f);
        continue;
      }
      this.add({
        severity,
        group,
        field: raw.rel === "" ? label : `${label} ${raw.rel}`,
        pointer: logical + raw.rel,
        goldenAt: raw.goldenAt,
        actualAt: raw.actualAt,
        ...values,
      });
    }
  }

  /** A plain value: prose → text kind, anything else → deep equality. */
  value(group: string[], label: string, logical: string, key: string, g: Json | undefined, a: Json | undefined, gAt: string, aAt: string): void {
    if (deepEqual(g, a)) return;
    const kind = TEXT_KEYS.has(key) ? "text" : "error";
    this.add({
      severity: this.severity(kind),
      group,
      field: label,
      pointer: logical,
      goldenAt: gAt,
      actualAt: aAt,
      ...(g === undefined ? { absent: "golden" as const } : { golden: g }),
      ...(a === undefined ? { absent: "actual" as const } : { actual: a }),
    });
  }

  schema(group: string[], label: string, logical: string, g: Json | undefined, gAt: string, a: Json | undefined, aAt: string, context: string): void {
    this.raws(group, label, logical, this.cmp.compare(g, gAt, a, aAt), context);
  }
}

function boolOr(value: Json | undefined, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** A media type object: schema structurally, examples as prose, the rest exactly. */
function mediaType(d: Diff, group: string[], label: string, logical: string, g: JsonObject, gAt: string, a: JsonObject, aAt: string, context: string): void {
  const keys = new Set([...Object.keys(g), ...Object.keys(a)]);
  for (const key of keys) {
    const lg = pointer(logical, key);
    if (key === "schema") d.schema(group, `${label} schema`, lg, g.schema, pointer(gAt, key), a.schema, pointer(aAt, key), context);
    else d.value(group, `${label} ${key}`, lg, key, g[key], a[key], pointer(gAt, key), pointer(aAt, key));
  }
}

function content(d: Diff, group: string[], label: string, logical: string, g: Json | undefined, gAt: string, a: Json | undefined, aAt: string, context: string): void {
  const gc = asObject(g);
  const ac = asObject(a);
  const gTypes = Object.keys(gc);
  const aTypes = Object.keys(ac);
  if (!deepEqual(gTypes.toSorted(), aTypes.toSorted())) {
    d.add({
      severity: "error",
      group,
      field: `${label} content types`,
      pointer: logical,
      golden: gTypes,
      actual: aTypes,
    });
  }
  for (const type of gTypes) {
    if (!Object.hasOwn(ac, type)) continue;
    mediaType(d, group, `${label} (${type})`, pointer(logical, type), asObject(gc[type]), pointer(gAt, type), asObject(ac[type]), pointer(aAt, type), context);
  }
}

interface Param {
  key: string;
  p: JsonObject;
  at: string;
}

function params(doc: Json, o: Operation): Param[] {
  const out: Param[] = [];
  const lists: [Json | undefined, string][] = [
    [o.item.parameters, pointer(o.itemAt, "parameters")],
    [o.op.parameters, pointer(o.at, "parameters")],
  ];
  for (const [list, base] of lists) {
    asArray(list).forEach((raw, i) => {
      const r = resolveRef(doc, raw, pointer(base, i));
      const p = asObject(r.node);
      out.push({ key: `${asString(p.in) ?? "?"} ${asString(p.name) ?? "?"}`, p, at: r.at });
    });
  }
  return out;
}

function compareParams(d: Diff, group: string[], logical: string, g: Operation, a: Operation, context: string): void {
  const gp = params(d.golden, g);
  const ap = params(d.actual, a);
  const gKeys = gp.map((p) => p.key);
  const aKeys = ap.map((p) => p.key);
  const missing = gKeys.filter((k) => !aKeys.includes(k));
  const extra = aKeys.filter((k) => !gKeys.includes(k));
  const base = pointer(logical, "parameters");
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`only in golden: ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`only in actual: ${extra.join(", ")}`);
    d.add({ severity: "error", group, field: "parameters", message: parts.join("; "), pointer: base });
  }
  const common = gKeys.filter((k) => aKeys.includes(k));
  const aOrder = aKeys.filter((k) => gKeys.includes(k));
  if (!deepEqual(common, aOrder)) {
    d.add({
      severity: "error",
      group,
      field: "parameters order",
      message: "parameter order differs (path parameters map to positional CLI arguments, options are listed in order)",
      golden: common,
      actual: aOrder,
      pointer: base,
    });
  }
  gp.forEach((gpar, gi) => {
    const apar = ap.find((p) => p.key === gpar.key);
    if (!apar) return;
    const label = `parameter ${gpar.key}`;
    const lg = pointer(base, gi);
    const isPath = gpar.p.in === "path";
    const gReq = boolOr(gpar.p.required, isPath);
    const aReq = boolOr(apar.p.required, isPath);
    if (gReq !== aReq) {
      d.add({ severity: "error", group, field: `${label} required`, golden: gReq, actual: aReq, pointer: pointer(lg, "required"), goldenAt: gpar.at, actualAt: apar.at });
    }
    const keys = new Set([...Object.keys(gpar.p), ...Object.keys(apar.p)]);
    for (const key of keys) {
      if (key === "name" || key === "in" || key === "required") continue;
      const gAt = pointer(gpar.at, key);
      const aAt = pointer(apar.at, key);
      if (key === "schema") d.schema(group, `${label} schema`, pointer(lg, key), gpar.p.schema, gAt, apar.p.schema, aAt, context);
      else if (key === "content") content(d, group, `${label}`, pointer(lg, key), gpar.p.content, gAt, apar.p.content, aAt, context);
      else d.value(group, `${label} ${key}`, pointer(lg, key), key, gpar.p[key], apar.p[key], gAt, aAt);
    }
  });
}

function compareBody(d: Diff, group: string[], logical: string, g: Operation, a: Operation, context: string): void {
  const lg = pointer(logical, "requestBody");
  if (g.op.requestBody === undefined && a.op.requestBody === undefined) return;
  if (g.op.requestBody === undefined || a.op.requestBody === undefined) {
    d.value(group, "requestBody", lg, "requestBody", g.op.requestBody, a.op.requestBody, pointer(g.at, "requestBody"), pointer(a.at, "requestBody"));
    return;
  }
  const rg = resolveRef(d.golden, g.op.requestBody, pointer(g.at, "requestBody"));
  const ra = resolveRef(d.actual, a.op.requestBody, pointer(a.at, "requestBody"));
  const gb = asObject(rg.node);
  const ab = asObject(ra.node);
  const gReq = boolOr(gb.required, false);
  const aReq = boolOr(ab.required, false);
  if (gReq !== aReq) d.add({ severity: "error", group, field: "requestBody required", golden: gReq, actual: aReq, pointer: pointer(lg, "required") });
  const keys = new Set([...Object.keys(gb), ...Object.keys(ab)]);
  for (const key of keys) {
    if (key === "required") continue;
    if (key === "content") content(d, group, "requestBody", pointer(lg, key), gb.content, pointer(rg.at, key), ab.content, pointer(ra.at, key), context);
    else d.value(group, `requestBody ${key}`, pointer(lg, key), key, gb[key], ab[key], pointer(rg.at, key), pointer(ra.at, key));
  }
}

function compareHeaders(d: Diff, group: string[], label: string, logical: string, g: Json | undefined, gAt: string, a: Json | undefined, aAt: string, context: string): void {
  const gh = asObject(g);
  const ah = asObject(a);
  const names = [...Object.keys(gh), ...Object.keys(ah).filter((k) => !Object.hasOwn(gh, k))];
  for (const name of names) {
    const lg = pointer(logical, name);
    if (!Object.hasOwn(ah, name) || !Object.hasOwn(gh, name)) {
      d.value(group, `${label} header ${name}`, lg, "header", gh[name], ah[name], pointer(gAt, name), pointer(aAt, name));
      continue;
    }
    const rg = resolveRef(d.golden, gh[name] ?? null, pointer(gAt, name));
    const ra = resolveRef(d.actual, ah[name] ?? null, pointer(aAt, name));
    const ho = asObject(rg.node);
    const ha = asObject(ra.node);
    const keys = new Set([...Object.keys(ho), ...Object.keys(ha)]);
    for (const key of keys) {
      if (key === "schema") d.schema(group, `${label} header ${name} schema`, pointer(lg, key), ho.schema, pointer(rg.at, key), ha.schema, pointer(ra.at, key), context);
      else if (key === "required") {
        const gr = boolOr(ho.required, false);
        const ar = boolOr(ha.required, false);
        if (gr !== ar) d.add({ severity: "error", group, field: `${label} header ${name} required`, golden: gr, actual: ar, pointer: pointer(lg, key) });
      } else d.value(group, `${label} header ${name} ${key}`, pointer(lg, key), key, ho[key], ha[key], pointer(rg.at, key), pointer(ra.at, key));
    }
  }
}

function compareResponses(d: Diff, group: string[], logical: string, g: Operation, a: Operation, context: string): void {
  const gr = asObject(g.op.responses);
  const ar = asObject(a.op.responses);
  const lg = pointer(logical, "responses");
  const gCodes = Object.keys(gr);
  const aCodes = Object.keys(ar);
  const missing = gCodes.filter((c) => !Object.hasOwn(ar, c));
  const extra = aCodes.filter((c) => !Object.hasOwn(gr, c));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`only in golden: ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`only in actual: ${extra.join(", ")}`);
    d.add({ severity: "error", group, field: "responses", message: parts.join("; "), pointer: lg });
  }
  for (const code of gCodes) {
    if (!Object.hasOwn(ar, code)) continue;
    const rg = resolveRef(d.golden, gr[code] ?? null, pointer(g.at, "responses", code));
    const ra = resolveRef(d.actual, ar[code] ?? null, pointer(a.at, "responses", code));
    const go = asObject(rg.node);
    const ao = asObject(ra.node);
    const lc = pointer(lg, code);
    const keys = new Set([...Object.keys(go), ...Object.keys(ao)]);
    for (const key of keys) {
      const label = `response ${code}`;
      if (key === "content") content(d, group, label, pointer(lc, key), go.content, pointer(rg.at, key), ao.content, pointer(ra.at, key), context);
      else if (key === "headers") compareHeaders(d, group, label, pointer(lc, key), go.headers, pointer(rg.at, key), ao.headers, pointer(ra.at, key), context);
      else d.value(group, `${label} ${key}`, pointer(lc, key), key, go[key], ao[key], pointer(rg.at, key), pointer(ra.at, key));
    }
  }
}

function compareOperation(d: Diff, g: Operation, a: Operation): void {
  const label = `${g.method.toUpperCase()} ${g.id ?? "(no operationId)"}`;
  const group = [g.path, label];
  const logical = pointer("/paths", g.path, g.method);
  const context = `${g.method.toUpperCase()} ${g.path}`;
  const keys = new Set([...Object.keys(g.op), ...Object.keys(a.op)]);
  for (const key of keys) {
    const gAt = pointer(g.at, key);
    const aAt = pointer(a.at, key);
    switch (key) {
      case "parameters":
        break;
      case "requestBody":
        compareBody(d, group, logical, g, a, context);
        break;
      case "responses":
        compareResponses(d, group, logical, g, a, context);
        break;
      default:
        d.value(group, key, pointer(logical, key), key, g.op[key], a.op[key], gAt, aAt);
    }
  }
  compareParams(d, group, logical, g, a, context);
  // Path-item level prose and servers (parameters are folded into each operation above).
  for (const key of new Set([...Object.keys(g.item), ...Object.keys(a.item)])) {
    if (key === "parameters" || (METHODS as readonly string[]).includes(key) || key === "$ref") continue;
    d.value(group, `path item ${key}`, pointer("/paths", g.path, key), key, g.item[key], a.item[key], pointer(g.itemAt, key), pointer(a.itemAt, key));
  }
}

function nameSet(d: Diff, group: string[], field: string, golden: string[], actual: string[], severity: Finding["severity"], ptr: string): void {
  const missing = golden.filter((n) => !actual.includes(n));
  const extra = actual.filter((n) => !golden.includes(n));
  if (missing.length === 0 && extra.length === 0) return;
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`only in golden: ${missing.join(", ")}`);
  if (extra.length > 0) parts.push(`only in actual: ${extra.join(", ")}`);
  d.add({ severity, group, field, message: parts.join("; "), pointer: ptr });
}

/** The items both sides have must come in the same order. */
function inOrder(d: Diff, group: string[], field: string, golden: string[], actual: string[], ptr: string): void {
  if (deepEqual(golden, actual)) return;
  const i = golden.findIndex((name, k) => actual[k] !== name);
  d.add({ severity: "error", group, field, message: `first difference at ${i}`, golden: golden.slice(i, i + 3), actual: actual.slice(i, i + 3), pointer: ptr });
}

function componentNames(doc: Json, reachable?: Set<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const components = asObject(asObject(doc).components);
  for (const kind of Object.keys(components)) {
    if (kind === "securitySchemes") continue;
    const names = Object.keys(asObject(components[kind])).filter(
      (name) => reachable === undefined || reachable.has(pointer("/components", kind, name)),
    );
    out.set(kind, names);
  }
  return out;
}

/** Tags used by operations, in first-use order. */
function usedTags(ops: Operation[]): Set<string> {
  const out = new Set<string>();
  for (const o of ops) for (const t of asArray(o.op.tags)) if (typeof t === "string") out.add(t);
  return out;
}

function compareDocument(d: Diff, gOps: Operation[], aOps: Operation[]): void {
  const g = asObject(d.golden);
  const a = asObject(d.actual);
  const sliced = d.options.module !== undefined;
  const group = ["(document)"];
  if (!sliced) {
    const keys = new Set([...Object.keys(g), ...Object.keys(a)]);
    for (const key of keys) {
      if (key === "paths" || key === "components" || key === "tags") continue;
      if (key === "info") {
        const gi = asObject(g.info);
        const ai = asObject(a.info);
        for (const ik of new Set([...Object.keys(gi), ...Object.keys(ai)])) {
          if (ik === "version") continue;
          d.value(group, `info ${ik}`, pointer("/info", ik), ik, gi[ik], ai[ik], pointer("/info", ik), pointer("/info", ik));
        }
        continue;
      }
      d.value(group, key, pointer("", key), key, g[key], a[key], pointer("", key), pointer("", key));
    }
    const gs = asObject(asObject(g.components).securitySchemes);
    const as = asObject(asObject(a.components).securitySchemes);
    for (const name of new Set([...Object.keys(gs), ...Object.keys(as)])) {
      const ptr = pointer("/components/securitySchemes", name);
      d.value(["components"], `securitySchemes ${name}`, ptr, "securityScheme", gs[name], as[name], ptr, ptr);
    }
  }
  // Tags: names must match (within the slice, only the tags its operations use); descriptions are prose.
  const used = sliced ? new Set([...usedTags(gOps), ...usedTags(aOps)]) : undefined;
  const gTags = asArray(g.tags).map(asObject).filter((t) => used === undefined || used.has(String(t.name)));
  const aTags = asArray(a.tags).map(asObject).filter((t) => used === undefined || used.has(String(t.name)));
  nameSet(d, group, "tags", gTags.map((t) => String(t.name)), aTags.map((t) => String(t.name)), "error", "/tags");
  // Order is binding too: tags are a list (merge order), paths a map in key order; an addition may not move v0.2.5's.
  const gTagNames = gTags.map((t) => String(t.name));
  const aTagNames = aTags.map((t) => String(t.name));
  inOrder(d, group, "tags order", gTagNames.filter((n) => aTagNames.includes(n)), aTagNames.filter((n) => gTagNames.includes(n)), "/tags");
  const gPaths = [...new Set(gOps.map((o) => o.path))];
  const aPaths = [...new Set(aOps.map((o) => o.path))];
  inOrder(d, group, "paths order", gPaths.filter((p) => aPaths.includes(p)), aPaths.filter((p) => gPaths.includes(p)), "/paths");
  gTags.forEach((gt, i) => {
    const actualTag = aTags.find((t) => t.name === gt.name);
    if (!actualTag) return;
    for (const key of new Set([...Object.keys(gt), ...Object.keys(actualTag)])) {
      if (key === "name") continue;
      d.value(group, `tag ${String(gt.name)} ${key}`, pointer("/tags", i, key), key, gt[key], actualTag[key], pointer("/tags", i, key), pointer("/tags", i, key));
    }
  });
  // Component names: a rename is allowed (schemas compare structurally), so only a warning.
  const gReach = sliced ? reachableRefs(d.golden, gOps.map((o) => o.op).concat(gOps.map((o) => o.item))) : undefined;
  const aReach = sliced ? reachableRefs(d.actual, aOps.map((o) => o.op).concat(aOps.map((o) => o.item))) : undefined;
  const gNames = componentNames(d.golden, gReach);
  const aNames = componentNames(d.actual, aReach);
  for (const kind of new Set([...gNames.keys(), ...aNames.keys()])) {
    nameSet(d, ["components"], `${kind} names`, gNames.get(kind) ?? [], aNames.get(kind) ?? [], "warning", pointer("/components", kind));
  }
  if (!sliced) {
    // Components no operation reaches are still visible in the document: compare same-named ones (warnings).
    const reached = reachableRefs(d.golden, gOps.map((o) => o.op).concat(gOps.map((o) => o.item)));
    const gs = asObject(asObject(g.components).schemas);
    const as = asObject(asObject(a.components).schemas);
    for (const name of Object.keys(gs)) {
      const ptr = pointer("/components/schemas", name);
      if (reached.has(ptr) || !Object.hasOwn(as, name)) continue;
      d.raws(["components", `#${ptr} (no operation uses it)`], "schema", ptr, d.cmp.compare(gs[name], ptr, as[name], ptr), ptr, true);
    }
  }
}

export interface OpenApiStats {
  goldenOperations: number;
  actualOperations: number;
  compared: number;
}

/** Diffs `actual` against `golden`; the findings go into a new report section. */
export function diffOpenApi(golden: Json, actual: Json, options: OpenApiOptions): Section {
  const title = `${options.actualLabel} vs ${options.goldenLabel}${options.module !== undefined ? ` [module ${options.module}]` : ""}`;
  const section = newSection("openapi", title);
  const d = new Diff(golden, actual, options);
  const gOps = operations(golden, options.module);
  const aOps = operations(actual, options.module);
  if (!isObject(actual) || !isObject(asObject(actual).paths)) {
    section.failure = "the actual document has no `paths` object";
    return section;
  }
  const aByKey = new Map(aOps.map((o) => [opKey(o), o]));
  const gByKey = new Map(gOps.map((o) => [opKey(o), o]));
  let compared = 0;
  for (const g of gOps) {
    const a = aByKey.get(opKey(g));
    if (!a) {
      const hints: string[] = [];
      const sameId = g.id !== undefined ? aOps.find((o) => o.id === g.id) : undefined;
      if (sameId) hints.push(`actual has ${g.id} at ${opKey(sameId)}`);
      const similar = aOps.find((o) => o.method === g.method && o.path !== g.path && template(o.path) === template(g.path));
      if (similar && similar !== sameId) hints.push(`actual has ${opKey(similar)} (other path parameter names)`);
      d.add({
        severity: "error",
        group: [g.path, `${g.method.toUpperCase()} ${g.id ?? "(no operationId)"}`],
        field: "operation",
        message: `only in golden${hints.length > 0 ? ` (${hints.join("; ")})` : ""}`,
        pointer: pointer("/paths", g.path, g.method),
      });
      continue;
    }
    compared++;
    compareOperation(d, g, a);
  }
  for (const a of aOps) {
    if (gByKey.has(opKey(a))) continue;
    d.add({
      severity: "error",
      group: [a.path, `${a.method.toUpperCase()} ${a.id ?? "(no operationId)"}`],
      field: "operation",
      message: "only in actual",
      pointer: pointer("/paths", a.path, a.method),
    });
  }
  compareDocument(d, gOps, aOps);
  const gPaths = new Set(gOps.map((o) => o.path));
  const aPaths = new Set(aOps.map((o) => o.path));
  section.stats = {
    paths: `${gPaths.size} golden / ${aPaths.size} actual`,
    operations: `${gOps.length} golden / ${aOps.length} actual / ${compared} compared`,
  };
  if (options.module !== undefined && gOps.length === 0 && aOps.length === 0) {
    const known = (BUILTIN_MODULES as readonly string[]).includes(canonicalModule(options.module));
    if ((options.newModules ?? []).includes(canonicalModule(options.module))) {
      section.notes.push(`module "${options.module}" is new since v0.2.5: every operation of it is a named addition`);
    } else if (known) section.notes.push(`module "${options.module}" has no operations on either side`);
    else section.failure = `module "${options.module}" selects no operation on either side (built-in modules: ${BUILTIN_MODULES.join(", ")})`;
  }
  section.findings = sortFindings(d.findings, gOps);
  return section;
}

/** Operations in golden document order, then components, then the document itself. */
function sortFindings(findings: Finding[], gOps: Operation[]): Finding[] {
  const order = new Map<string, number>();
  gOps.forEach((o, i) => {
    if (!order.has(o.path)) order.set(o.path, i);
  });
  const rank = (f: Finding): number => {
    const head = f.group[0] ?? "";
    if (head === "components") return 1e9;
    if (head === "(document)") return 2e9;
    return order.get(head) ?? 5e8;
  };
  return findings
    .map((f, i) => ({ f, i }))
    .toSorted((x, y) => rank(x.f) - rank(y.f) || x.i - y.i)
    .map((x) => x.f);
}
