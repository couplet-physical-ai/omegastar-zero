// Response properties added since v0.2.5. Human tables and field views leave them out.
// Their columns and lines stay as v0.2.5 printed them, since people read them with grep and awk.
// `--json` and MCP keep every property.
// The list is the `openapi` part of tests/parity/golden/added-0.3.0.json; a test checks that they agree.

import { isObject as isJsonObject, type Json, type JsonObject } from "./json.ts";

/** One added property: where it sits (a schema, and inside it `at` or the allOf `member`) and its name. */
export interface AddedProperty {
  readonly schema: string;
  readonly at?: string;
  readonly member?: number;
  readonly name: string;
}

export const ADDED_PROPERTIES: readonly AddedProperty[] = [
  { schema: "KeyView", name: "follows_owner" },
  { schema: "KeyView", name: "cannot_reach" },
  { schema: "KeyView", name: "current" },
  { schema: "Items_KeyView", at: "/properties/items/items", name: "follows_owner" },
  { schema: "Items_KeyView", at: "/properties/items/items", name: "cannot_reach" },
  { schema: "Items_KeyView", at: "/properties/items/items", name: "current" },
  { schema: "Task", name: "assignee_ids" },
  { schema: "NewTask", name: "assignee_ids" },
  { schema: "TaskPatch", name: "assignee_ids" },
  { schema: "DocsPage", member: 1, name: "labels" },
  { schema: "ContributedSpace", name: "group" },
];

/**
 * Added properties whose values a person must still see: shown in the v0.2.5 column they extend.
 * A task with several assignees lists them all in its assignee column; a task with one keeps v0.2.5's line.
 */
const FOLDS: readonly { readonly place: string; readonly from: string; readonly into: string }[] = [
  { place: "Task", from: "assignee_ids", into: "assignee_id" },
];

/** `<schema><pointer>` of the place an added property sits, as the walk below names places. */
const placeOf = (p: AddedProperty): string => `${p.schema}${p.at ?? (p.member === undefined ? "" : `/allOf/${p.member}`)}`;

const HIDDEN: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const places = new Map<string, Set<string>>();
  for (const p of ADDED_PROPERTIES) {
    const place = placeOf(p);
    places.set(place, (places.get(place) ?? new Set()).add(p.name));
  }
  return places;
})();

type Schema = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON schema of the operation's success answer in the OpenAPI document `doc`, if it has one. */
export function answerSchema(doc: unknown, method: string, path: string): Schema | undefined {
  const paths = isObject(doc) ? doc.paths : undefined;
  const item = isObject(paths) ? paths[path] : undefined;
  const operation = isObject(item) ? item[method.toLowerCase()] : undefined;
  const responses = isObject(operation) ? operation.responses : undefined;
  if (!isObject(responses)) return undefined;
  for (const [status, response] of Object.entries(responses)) {
    if (!status.startsWith("2") || !isObject(response) || !isObject(response.content)) continue;
    const media = response.content["application/json"];
    if (isObject(media) && isObject(media.schema)) return media.schema;
  }
  return undefined;
}

/**
 * `value` without the added properties that the schema it answers to names, for human output.
 * Schema objects are plain JSON (`isObject`).
 * Answer objects are the CLI's JSON values (`isJsonObject`), whose numbers may be wrapped.
 */
export function withoutAdded(value: Json, schema: Schema | undefined, doc: unknown): Json {
  if (schema === undefined) return value;
  const components = isObject(doc) && isObject(doc.components) && isObject(doc.components.schemas) ? doc.components.schemas : {};
  return walk(value, schema, "", components, new Set());
}

function walk(value: Json, schema: Schema, place: string, components: Record<string, unknown>, seen: Set<string>): Json {
  const ref = schema.$ref;
  if (typeof ref === "string") {
    const name = ref.replace(/^#\/components\/schemas\//, "");
    const target = components[name];
    // A schema that refers to itself is walked once per value path, which ends with the value.
    return isObject(target) && !seen.has(name) ? walk(value, target, name, components, new Set(seen).add(name)) : value;
  }
  let out = value;
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const members = schema[key];
    if (!Array.isArray(members)) continue;
    members.forEach((member, i) => {
      if (isObject(member)) out = walk(out, member, `${place}/${key}/${i}`, components, seen);
    });
  }
  if (Array.isArray(out) && isObject(schema.items)) {
    const items = schema.items;
    return out.map((item) => walk(item, items, `${place}/items`, components, seen));
  }
  if (!isJsonObject(out)) return out;
  const hidden = HIDDEN.get(place);
  const properties = isObject(schema.properties) ? schema.properties : {};
  const kept: JsonObject = {};
  const folded = new Map<string, Json>();
  for (const fold of FOLDS) {
    const all = out[fold.from];
    if (fold.place === place && Array.isArray(all) && all.length > 1 && Object.hasOwn(out, fold.into)) {
      folded.set(fold.into, all.map(String).join(", "));
    }
  }
  for (const [name, field] of Object.entries(out)) {
    if (hidden?.has(name) === true) continue;
    const fieldSchema = properties[name];
    const shown =
      folded.get(name) ?? (isObject(fieldSchema) ? walk(field, fieldSchema, `${place}/properties/${name}`, components, seen) : field);
    // `Map::insert`, also for a key such as `__proto__`.
    Object.defineProperty(kept, name, { value: shown, enumerable: true, writable: true, configurable: true });
  }
  return kept;
}
