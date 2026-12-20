// Compares JSON Schemas from OpenAPI 3.x documents and MCP input schemas.
//
// Each document resolves local `$ref`s against itself.
// Component renames and inline-versus-reference forms can still compare equal.
// Recursive comparisons treat an active pair as equal.
//
// Every structural keyword must match.
// Examples include type, properties, required, enum, format, nullable, and items.
// They also include oneOf, anyOf, allOf, and additionalProperties.
// Prose keywords are reported with kind "text".
//
// `type` values must match as written.
// Thus, `"string"` differs from `["string"]`.
// The lists `["string", "null"]` and `["null", "string"]` also differ.

import { escape as escapeToken } from "@swaggerexpert/json-pointer";
import stableStringify from "json-stable-stringify";

import { at, deepEqual, isObject, show, type Json, type JsonObject } from "./json.ts";

export type Kind = "error" | "text" | "order";

export interface RawDiff {
  /** Pointer relative to the compared root, as walked on the golden side. */
  rel: string;
  kind: Kind;
  message?: string;
  golden?: Json;
  actual?: Json;
  absent?: "golden" | "actual";
  /** Physical pointers of the differing nodes in their own documents. */
  goldenAt: string;
  actualAt: string;
}

/** Prose: differences are "text" findings, errors like any other (the prose is binding). */
export const TEXT_KEYS: ReadonlySet<string> = new Set([
  "description",
  "title",
  "summary",
  "$comment",
  "example",
  "examples",
  "externalDocs",
]);

/** Keywords whose value is one schema. */
const SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "not",
  "contains",
  "propertyNames",
  "if",
  "then",
  "else",
  "contentSchema",
]);

/** Keywords whose value maps names to schemas. */
const SCHEMA_MAP_KEYS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** Keywords whose value is a list of schemas. */
const SCHEMA_LIST_KEYS: ReadonlySet<string> = new Set(["oneOf", "anyOf", "allOf", "prefixItems"]);

/** Lists whose order carries no meaning (prefixItems is positional, so it is not here). */
const UNORDERED_LISTS: ReadonlySet<string> = new Set(["oneOf", "anyOf", "allOf"]);

interface Side {
  doc: Json;
  /** $ref targets merged with their sibling keywords, cached so object identity is stable. */
  merged: Map<string, JsonObject>;
}

interface Resolved {
  node: Json;
  at: string;
  refs: string[];
  error?: string;
}

const MAX_DEPTH = 256;

/** Follows a chain of local $refs; sibling keywords of a $ref win over the target's own. */
export function resolveRef(doc: Json, node: Json, nodeAt: string, cache?: Map<string, JsonObject>): Resolved {
  const refs: string[] = [];
  let current: Json = node;
  let currentAt = nodeAt;
  let siblings: JsonObject = {};
  while (isObject(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    const { $ref: _ref, ...rest } = current;
    siblings = { ...rest, ...siblings };
    if (!ref.startsWith("#")) return { node: current, at: currentAt, refs, error: `non-local $ref ${ref}` };
    if (refs.includes(ref)) return { node: current, at: currentAt, refs, error: `$ref loop at ${ref}` };
    refs.push(ref);
    const target = at(doc, ref);
    if (target === undefined) return { node: current, at: currentAt, refs, error: `unresolved $ref ${ref}` };
    current = target;
    currentAt = ref.slice(1);
  }
  if (refs.length > 0 && Object.keys(siblings).length > 0 && isObject(current)) {
    const key = `${refs.join(">")}|${stableStringify(siblings)}`;
    let merged = cache?.get(key);
    if (!merged) {
      merged = { ...current, ...siblings };
      cache?.set(key, merged);
    }
    current = merged;
  }
  return { node: current, at: currentAt, refs };
}

/**
 * Names type-form differences when both values list the same types.
 * It distinguishes a string from a one-item list and lists in a different order.
 * Both forms remain errors because both are explicit in the document.
 * The message only describes the differing form.
 */
function typeNames(v: Json): string[] | undefined {
  return typeof v === "string" ? [v] : Array.isArray(v) && v.every((t) => typeof t === "string") ? (v as string[]).toSorted() : undefined;
}

function typeFormLabel(v: Json): string {
  return typeof v === "string" ? "a string" : Array.isArray(v) && v.length === 1 ? "a one-item list" : "a list";
}

function stableJsonKey(v: Json): string {
  return stableStringify(v) ?? "";
}

function typeForm(golden: Json, actual: Json): string | undefined {
  const g = typeNames(golden);
  const a = typeNames(actual);
  if (!g || !a || !deepEqual(g, a)) return undefined;
  if (typeof golden === "string" || typeof actual === "string") return `same type written as ${typeFormLabel(golden)} in golden and as ${typeFormLabel(actual)} in actual`;
  return "same types in another order";
}

function setDiff(golden: Json[], actual: Json[]): { missing: Json[]; extra: Json[] } {
  const g = new Set(golden.map(stableJsonKey));
  const a = new Set(actual.map(stableJsonKey));
  return {
    missing: golden.filter((v) => !a.has(stableJsonKey(v))),
    extra: actual.filter((v) => !g.has(stableJsonKey(v))),
  };
}

function listText(values: Json[]): string {
  return values.map((v) => (typeof v === "string" ? v : show(v, 60))).join(", ");
}

function prefix(diffs: RawDiff[], token: string): RawDiff[] {
  return diffs.map((d) => ({ ...d, rel: `/${escapeToken(token)}${d.rel}` }));
}

function hasErrors(diffs: RawDiff[]): boolean {
  return diffs.some((d) => d.kind === "error");
}

/**
 * Compares schemas of two documents. Reuse one instance for every schema of a document pair:
 * results of component pairs are memoized.
 */
export class SchemaComparator {
  private readonly golden: Side;
  private readonly actual: Side;
  private readonly active = new Map<object, Set<object>>();
  private readonly memo = new Map<object, Map<object, RawDiff[]>>();
  private depth = 0;

  constructor(goldenDoc: Json, actualDoc: Json) {
    this.golden = { doc: goldenDoc, merged: new Map() };
    this.actual = { doc: actualDoc, merged: new Map() };
  }

  /** Every difference between the schema at `gAt` in golden and the one at `aAt` in actual. */
  compare(g: Json | undefined, gAt: string, a: Json | undefined, aAt: string): RawDiff[] {
    if (g === undefined && a === undefined) return [];
    if (g === undefined) return [{ rel: "", kind: "error", absent: "golden", actual: a, goldenAt: gAt, actualAt: aAt }];
    if (a === undefined) return [{ rel: "", kind: "error", absent: "actual", golden: g, goldenAt: gAt, actualAt: aAt }];
    const rg = resolveRef(this.golden.doc, g, gAt, this.golden.merged);
    const ra = resolveRef(this.actual.doc, a, aAt, this.actual.merged);
    if (rg.error !== undefined || ra.error !== undefined) {
      // A dangling $ref (v0.2.5 has a few) must dangle the same way on the other side.
      if (rg.error !== undefined && ra.error !== undefined && rg.error === ra.error && deepEqual(rg.node, ra.node)) return [];
      const out: RawDiff[] = [];
      if (rg.error !== undefined) out.push({ rel: "", kind: "error", message: `golden: ${rg.error}`, goldenAt: gAt, actualAt: aAt });
      if (ra.error !== undefined) out.push({ rel: "", kind: "error", message: `actual: ${ra.error}`, goldenAt: gAt, actualAt: aAt });
      return out;
    }
    const gn = rg.node;
    const an = ra.node;
    if (!isObject(gn) || !isObject(an)) {
      return deepEqual(gn, an) ? [] : [{ rel: "", kind: "error", golden: gn, actual: an, goldenAt: rg.at, actualAt: ra.at }];
    }
    const cached = this.memo.get(gn)?.get(an);
    if (cached) return cached;
    const running = this.active.get(gn);
    if (running?.has(an)) return [];
    if (this.depth > MAX_DEPTH) {
      return [{ rel: "", kind: "error", message: `schemas nested deeper than ${MAX_DEPTH} levels`, goldenAt: rg.at, actualAt: ra.at }];
    }
    let set = running;
    if (!set) {
      set = new Set();
      this.active.set(gn, set);
    }
    set.add(an);
    this.depth++;
    let diffs: RawDiff[];
    try {
      diffs = this.objects(gn, rg.at, an, ra.at);
    } finally {
      this.depth--;
      set.delete(an);
    }
    let byActual = this.memo.get(gn);
    if (!byActual) {
      byActual = new Map();
      this.memo.set(gn, byActual);
    }
    byActual.set(an, diffs);
    return diffs;
  }

  private objects(g: JsonObject, gAt: string, a: JsonObject, aAt: string): RawDiff[] {
    const out: RawDiff[] = [];
    const keys = [...Object.keys(g), ...Object.keys(a).filter((k) => !Object.hasOwn(g, k))];
    for (const key of keys) {
      if (key === "$ref") continue;
      const hasG = Object.hasOwn(g, key);
      const hasA = Object.hasOwn(a, key);
      const gv = g[key];
      const av = a[key];
      const gk = `${gAt}/${escapeToken(key)}`;
      const ak = `${aAt}/${escapeToken(key)}`;
      const here = (d: Omit<RawDiff, "rel" | "goldenAt" | "actualAt">): RawDiff => ({
        rel: `/${escapeToken(key)}`,
        goldenAt: gk,
        actualAt: ak,
        ...d,
      });
      if (TEXT_KEYS.has(key)) {
        if (!deepEqual(gv, av)) out.push(here(missingOr("text", hasG, hasA, gv, av)));
        continue;
      }
      if (!hasG || !hasA) {
        out.push(here(missingOr("error", hasG, hasA, gv, av)));
        continue;
      }
      if (gv === undefined || av === undefined) continue;
      if (key === "type") {
        if (!deepEqual(gv, av)) {
          const message = typeForm(gv, av);
          out.push(here({ kind: "error", ...(message !== undefined ? { message } : {}), golden: gv, actual: av }));
        }
        continue;
      }
      if (key === "required" || key === "enum") {
        out.push(...this.valueSet(key, gv, av, here));
        continue;
      }
      if (SCHEMA_MAP_KEYS.has(key) && isObject(gv) && isObject(av)) {
        out.push(...this.schemaMap(key, gv, gk, av, ak));
        continue;
      }
      if (SCHEMA_LIST_KEYS.has(key) && Array.isArray(gv) && Array.isArray(av)) {
        out.push(...this.schemaList(key, gv, gk, av, ak));
        continue;
      }
      if (key === "items" && Array.isArray(gv) && Array.isArray(av)) {
        out.push(...this.schemaList("items", gv, gk, av, ak));
        continue;
      }
      if (SCHEMA_KEYS.has(key)) {
        out.push(...prefix(this.compare(gv, gk, av, ak), key));
        continue;
      }
      if (!deepEqual(gv, av)) out.push(here({ kind: "error", golden: gv, actual: av }));
    }
    return out;
  }

  private valueSet(
    key: string,
    gv: Json,
    av: Json,
    here: (d: Omit<RawDiff, "rel" | "goldenAt" | "actualAt">) => RawDiff,
  ): RawDiff[] {
    if (!Array.isArray(gv) || !Array.isArray(av)) {
      return deepEqual(gv, av) ? [] : [here({ kind: "error", golden: gv, actual: av })];
    }
    if (deepEqual(gv, av)) return [];
    const { missing, extra } = setDiff(gv, av);
    if (missing.length === 0 && extra.length === 0 && gv.length === av.length) {
      return [here({ kind: "order", message: `same ${key} values in another order`, golden: gv, actual: av })];
    }
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`only in golden: ${listText(missing)}`);
    if (extra.length > 0) parts.push(`only in actual: ${listText(extra)}`);
    if (parts.length === 0) parts.push("duplicate values differ");
    return [here({ kind: "error", message: parts.join("; "), golden: gv, actual: av })];
  }

  private schemaMap(key: string, g: JsonObject, gAt: string, a: JsonObject, aAt: string): RawDiff[] {
    const out: RawDiff[] = [];
    const names = [...Object.keys(g), ...Object.keys(a).filter((k) => !Object.hasOwn(g, k))];
    for (const name of names) {
      const gn = `${gAt}/${escapeToken(name)}`;
      const an = `${aAt}/${escapeToken(name)}`;
      if (!Object.hasOwn(a, name)) {
        out.push({ rel: `/${escapeToken(key)}/${escapeToken(name)}`, kind: "error", absent: "actual", golden: g[name], goldenAt: gn, actualAt: an });
        continue;
      }
      if (!Object.hasOwn(g, name)) {
        out.push({ rel: `/${escapeToken(key)}/${escapeToken(name)}`, kind: "error", absent: "golden", actual: a[name], goldenAt: gn, actualAt: an });
        continue;
      }
      out.push(...prefix(prefix(this.compare(g[name], gn, a[name], an), name), key));
    }
    return out;
  }

  private schemaList(key: string, g: Json[], gAt: string, a: Json[], aAt: string): RawDiff[] {
    const pairwise = (gi: number, ai: number) => this.compare(g[gi], `${gAt}/${gi}`, a[ai], `${aAt}/${ai}`);
    if (g.length === a.length) {
      const ordered = g.map((_, i) => prefix(prefix(pairwise(i, i), String(i)), key));
      if (!ordered.some(hasErrors) || !UNORDERED_LISTS.has(key)) return ordered.flat();
      const match = this.matching(g.length, a.length, pairwise);
      if (match.unmatchedGolden.length === 0) {
        const out: RawDiff[] = [
          {
            rel: `/${escapeToken(key)}`,
            kind: "order",
            message: `same ${key} members in another order (golden→actual: ${match.pairs.map(([x, y]) => `${x}→${y}`).join(", ")})`,
            goldenAt: gAt,
            actualAt: aAt,
          },
        ];
        for (const [gi, ai] of match.pairs) out.push(...prefix(prefix(pairwise(gi, ai), String(gi)), key));
        return out;
      }
      return ordered.flat();
    }
    const match = UNORDERED_LISTS.has(key)
      ? this.matching(g.length, a.length, pairwise)
      : this.prefixMatching(g.length, a.length, pairwise);
    const out: RawDiff[] = [
      {
        rel: `/${escapeToken(key)}`,
        kind: "error",
        message: `golden has ${g.length} members, actual ${a.length}`,
        goldenAt: gAt,
        actualAt: aAt,
      },
    ];
    for (const gi of match.unmatchedGolden) {
      out.push({ rel: `/${escapeToken(key)}/${gi}`, kind: "error", absent: "actual", golden: g[gi], goldenAt: `${gAt}/${gi}`, actualAt: `${aAt}/${gi}` });
    }
    for (const ai of match.unmatchedActual) {
      out.push({ rel: `/${escapeToken(key)}/${ai}`, kind: "error", absent: "golden", actual: a[ai], goldenAt: `${gAt}/${ai}`, actualAt: `${aAt}/${ai}` });
    }
    return out;
  }

  /** Greedy one-to-one matching of members that compare without errors. */
  private matching(
    gl: number,
    al: number,
    pairwise: (gi: number, ai: number) => RawDiff[],
  ): { pairs: [number, number][]; unmatchedGolden: number[]; unmatchedActual: number[] } {
    const used = new Set<number>();
    const pairs: [number, number][] = [];
    const unmatchedGolden: number[] = [];
    for (let gi = 0; gi < gl; gi++) {
      let found = -1;
      for (let ai = 0; ai < al; ai++) {
        if (used.has(ai)) continue;
        if (!hasErrors(pairwise(gi, ai))) {
          found = ai;
          break;
        }
      }
      if (found < 0) unmatchedGolden.push(gi);
      else {
        used.add(found);
        pairs.push([gi, found]);
      }
    }
    const unmatchedActual = [...Array(al).keys()].filter((ai) => !used.has(ai));
    return { pairs, unmatchedGolden, unmatchedActual };
  }

  /** Positional lists: members match by index up to the shorter length. */
  private prefixMatching(
    gl: number,
    al: number,
    pairwise: (gi: number, ai: number) => RawDiff[],
  ): { pairs: [number, number][]; unmatchedGolden: number[]; unmatchedActual: number[] } {
    const pairs: [number, number][] = [];
    const unmatchedGolden: number[] = [];
    const unmatchedActual: number[] = [];
    for (let i = 0; i < Math.max(gl, al); i++) {
      if (i < gl && i < al && !hasErrors(pairwise(i, i))) pairs.push([i, i]);
      else {
        if (i < gl) unmatchedGolden.push(i);
        if (i < al) unmatchedActual.push(i);
      }
    }
    return { pairs, unmatchedGolden, unmatchedActual };
  }
}

function missingOr(
  kind: Kind,
  hasG: boolean,
  hasA: boolean,
  gv: Json | undefined,
  av: Json | undefined,
): Omit<RawDiff, "rel" | "goldenAt" | "actualAt"> {
  if (!hasA) return { kind, absent: "actual", golden: gv };
  if (!hasG) return { kind, absent: "golden", actual: av };
  return { kind, golden: gv, actual: av };
}

/** Shortcut: the differences between two standalone schemas, each resolving $refs inside itself. */
export function compareStandalone(golden: Json, actual: Json): RawDiff[] {
  return new SchemaComparator(golden, actual).compare(golden, "", actual, "");
}
