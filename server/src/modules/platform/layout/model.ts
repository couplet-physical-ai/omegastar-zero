// Wire types reproduce serde's JSON behavior. Each schema ignores unknown keys and applies `#[serde(default)]`.
// `Option` fields accept a missing key or `null`. Each `serialize*` function returns serde's plain object.
// Struct key order is preserved, and `skip_serializing_if` is honored.
// Keys in `BTreeMap` and `serde_json::Map` sort by byte order.
//
// `LayoutNode` stores the resolver's private `Mark` under the `MARK` symbol. Rust skips it during serde serialization.
// Symbol keys never appear in JSON, and schemas do not read them.
//
// Core's `parseJson` stores `props` numbers as plain numbers, `F64` floats such as `1.0`, or raw JSON.
// Raw JSON represents integers above 2^53. Numbers are leaves, never objects.
// Core's `jsonText` writes each form as serde does.
// `i64` fields reject floats and preserve integers above 2^53 as `bigint`. Serializers write them as raw JSON.

import { z } from "zod";

import {
  chronoTimestamp,
  compareUtf8,
  datetime,
  i32,
  i64Exact,
  jsonText,
  serde,
  sortKeys,
  usizeExact,
  value as jsonValueSchema,
} from "../../../core/index.ts";
import { intValue, isNumberLeaf } from "../apis/spec.ts";
import type { Audience } from "../audience.ts";
import { AudienceSchema, defaultAudience, serializeAudience } from "../audience.ts";
import type { PluginInput } from "../plugins/model.ts";
import { fromJson, PluginInputSchema, serializePluginInput } from "../plugins/model.ts";

export const LAYOUT_SCHEMA = "omegastar-layout/1";

// Helpers shared with resolve.ts

/** Whether `value` is a JSON object (serde_json's `Value::Object`); core's `F64` and raw JSON numbers are not. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !isNumberLeaf(value);
}

/** Sets an own enumerable key, even one named `__proto__`, as a map insert does. */
export function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** `map.get(key)` on a plain object without reaching `Object.prototype`. */
export function getOwn<T>(target: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(target, key) ? target[key] : undefined;
}

/**
 * Compact JSON text comes from the `serialize*` functions or the database.
 * Core's `jsonText` matches `serde_json::to_vec`.
 * Struct keys stay in insertion order. Maps sort keys by byte order, including array-index keys such as `"10"`.
 * The writer formats `F64`, raw JSON and `bigint` numbers as serde does.
 */
export { jsonText };

/** A deep copy of a JSON value (`Value::clone`). */
export function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneValue) as T;
  if (isJsonObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) setOwn(out, key, cloneValue(value[key]));
    return out as T;
  }
  return value;
}

function sortedRecord<T>(map: Record<string, T>, each: (value: T) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(map).toSorted(compareUtf8)) setOwn(out, key, each(map[key] as T));
  return out;
}

// Core's serde layer at `server/src/core/serde` uses the following schemas for Rust-compatible JSON reading.
// `jsonBody` and `fromJson` match `serde_json` and `serde_derive`. The layer adds no zod refinements or transforms.
// An `Option` with value `None` becomes an absent key.

/** `Option<String>`. */
const optString = () => z.string().nullish();
/** `BTreeMap<String, String>`. */
const stringMap = () => z.record(z.string(), z.string());
/** `serde_json::Map<String, Value>`: any JSON object; its values as core's `parseJson` holds them. */
const valueMap = () => z.record(z.string(), jsonValueSchema());

// LayoutNode

/** What resolution knows about a node beyond its fields (never serialized). */
export interface Mark {
  /** Added by an overlay: `remove` deletes it instead of hiding it. */
  added: boolean;
  /** Hidden by a locked overlay. */
  lockedHide: boolean;
}

/** The symbol key of a node's [`Mark`]. */
export const MARK: unique symbol = Symbol("layout.mark");

/** The node's mark, created (all false) when it has none yet. */
export function markOf(node: LayoutNode): Mark {
  let mark = node[MARK];
  if (mark === undefined) {
    mark = { added: false, lockedHide: false };
    node[MARK] = mark;
  }
  return mark;
}

/**
 * One node of the layout tree. Spaces hold `nav`, pages hold `sections`, sections hold `children`.
 * The schema describes those lists as plain objects, so tools that inline `$ref`s never recurse.
 * No-code pages are pages whose sections name a view (`os.table`, `os.form`, `os.detail`) and an API in `props`.
 */
export interface LayoutNode {
  /** `^[a-z0-9][a-z0-9._:/~-]{0,127}$`, unique among its siblings. */
  id: string;
  /** A section's kind (`section`, `tab`, `column`, …). */
  kind?: string | null;
  title?: string | null;
  label?: string | null;
  icon?: string | null;
  description?: string | null;
  /** Nav entries: the page they open. */
  page?: string | null;
  /** Spaces: the page they land on. */
  home?: string | null;
  /** Pages and sections: `os.<name>` or `plugin:<plugin-id>/<expose>`. */
  component?: string | null;
  /** Pages: `builtin`, `config` or `plugin`. */
  source?: string | null;
  plugin?: string | null;
  hidden: boolean;
  /** Resolved layouts only: hidden by a locked overlay, so a person's own overlay cannot show it. */
  locked: boolean;
  params?: Record<string, string> | null;
  props: Record<string, unknown>;
  /** Spaces: their nav entries, each a layout node. */
  nav: LayoutNode[];
  /** Pages: their sections, each a layout node. */
  sections: LayoutNode[];
  /** Sections: the sections inside them, each a layout node. */
  children: LayoutNode[];
  /** What resolution knows about the node beyond its fields. */
  [MARK]?: Mark;
}

/** `LayoutNode::default()` with `fields` set. */
export function layoutNode(fields: Partial<LayoutNode>): LayoutNode {
  return { id: "", hidden: false, locked: false, props: {}, nav: [], sections: [], children: [], ...fields };
}

/** `Vec<LayoutNode>` with `#[serde(default)]`; the getters below make the schema recursive without `z.lazy`. */
function nodeList(): z.ZodType<LayoutNode[]> {
  return z.array(LayoutNodeSchema).default(() => []) as unknown as z.ZodType<LayoutNode[]>;
}

export const LayoutNodeSchema: z.ZodType<LayoutNode> = serde(
  z.object({
    id: z.string(),
    kind: optString(),
    title: optString(),
    label: optString(),
    icon: optString(),
    description: optString(),
    page: optString(),
    home: optString(),
    component: optString(),
    source: optString(),
    plugin: optString(),
    hidden: z.boolean().default(false),
    locked: z.boolean().default(false),
    params: stringMap().nullish(),
    props: valueMap().default(() => ({})),
    get nav(): z.ZodType<LayoutNode[]> {
      return nodeList();
    },
    get sections(): z.ZodType<LayoutNode[]> {
      return nodeList();
    },
    get children(): z.ZodType<LayoutNode[]> {
      return nodeList();
    },
  }),
  { name: "LayoutNode" },
) as unknown as z.ZodType<LayoutNode>;

/** `LayoutNode::clone`: a deep copy, mark included. */
export function cloneLayoutNode(node: LayoutNode): LayoutNode {
  const copy: LayoutNode = {
    id: node.id,
    hidden: node.hidden,
    locked: node.locked,
    props: cloneValue(node.props),
    nav: node.nav.map(cloneLayoutNode),
    sections: node.sections.map(cloneLayoutNode),
    children: node.children.map(cloneLayoutNode),
  };
  for (const key of OPTION_FIELDS) {
    const value = node[key];
    if (value != null) copy[key] = value;
  }
  if (node.params != null) copy.params = { ...node.params };
  const mark = node[MARK];
  if (mark !== undefined) copy[MARK] = { ...mark };
  return copy;
}

const OPTION_FIELDS = [
  "kind",
  "title",
  "label",
  "icon",
  "description",
  "page",
  "home",
  "component",
  "source",
  "plugin",
] as const;

export function serializeLayoutNode(node: LayoutNode): Record<string, unknown> {
  const out: Record<string, unknown> = { id: node.id };
  for (const key of OPTION_FIELDS) {
    const value = node[key];
    if (value != null) out[key] = value;
  }
  if (node.hidden) out.hidden = true;
  if (node.locked) out.locked = true;
  if (node.params != null) out.params = sortedRecord(node.params, (v) => v);
  if (Object.keys(node.props).length > 0) out.props = sortKeys(node.props);
  if (node.nav.length > 0) out.nav = node.nav.map(serializeLayoutNode);
  if (node.sections.length > 0) out.sections = node.sections.map(serializeLayoutNode);
  if (node.children.length > 0) out.children = node.children.map(serializeLayoutNode);
  return out;
}

// Layout

/** An op that did not apply: its overlay, its index there, why, and the address it names. */
export interface LayoutWarning {
  overlay: string;
  /** A `usize`: a `bigint` beyond 2^53. */
  op: number | bigint;
  /** `target_missing`, `parent_missing`, `kind_mismatch`, `anchor_missing`, `id_conflict`, `invalid_op` or `locked`. */
  code: string;
  target: string;
}

export const LayoutWarningSchema = serde(
  z.object({
    overlay: z.string(),
    op: usizeExact(),
    code: z.string(),
    target: z.string(),
  }),
  { name: "LayoutWarning" },
);

export function serializeLayoutWarning(w: LayoutWarning): Record<string, unknown> {
  return { overlay: w.overlay, op: intValue(w.op), code: w.code, target: w.target };
}

/** A layout: the base, or the base with overlays applied. */
export interface Layout {
  /** `omegastar-layout/1`. */
  schema: string;
  revision: string;
  /** What the layout was resolved on: `stored-<revision>`, or `empty` before a base is stored. */
  base: string;
  global: LayoutNode[];
  spaces: LayoutNode[];
  pages: Record<string, LayoutNode>;
  warnings: LayoutWarning[];
}

export const LayoutSchema: z.ZodType<Layout> = serde(
  z.object({
    schema: z.string().default(""),
    revision: z.string().default(""),
    base: z.string().default(""),
    global: nodeList(),
    spaces: nodeList(),
    pages: z.record(z.string(), LayoutNodeSchema).default(() => ({})),
    warnings: z.array(LayoutWarningSchema).default(() => []),
  }),
  { name: "Layout" },
) as unknown as z.ZodType<Layout>;

/** `Layout::empty(base)`. */
export function layoutEmpty(base: string): Layout {
  return { schema: LAYOUT_SCHEMA, revision: "", base, global: [], spaces: [], pages: {}, warnings: [] };
}

export function serializeLayout(layout: Layout): Record<string, unknown> {
  return {
    schema: layout.schema,
    revision: layout.revision,
    base: layout.base,
    global: layout.global.map(serializeLayoutNode),
    spaces: layout.spaces.map(serializeLayoutNode),
    pages: sortedRecord(layout.pages, serializeLayoutNode),
    warnings: layout.warnings.map(serializeLayoutWarning),
  };
}

/** The exact JSON text serde writes for a layout (see [`jsonText`]). */
export function layoutJson(layout: Layout): string {
  return jsonText(serializeLayout(layout));
}

// Ops

/** Where an added or moved node goes; the end of its list when none is set. */
export interface Placement {
  before?: string | null;
  after?: string | null;
  /** An `i64`: a `bigint` beyond 2^53. */
  index?: number | bigint | null;
}

export const PlacementSchema: z.ZodType<Placement> = serde(
  z.object({
    before: optString(),
    after: optString(),
    index: i64Exact().nullish(),
  }),
  { name: "Placement" },
) as unknown as z.ZodType<Placement>;

export function serializePlacement(place: Placement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (place.before != null) out.before = place.before;
  if (place.after != null) out.after = place.after;
  if (place.index != null) out.index = intValue(place.index);
  return out;
}

export interface SetValues {
  title?: string | null;
  label?: string | null;
  icon?: string | null;
  description?: string | null;
  params?: Record<string, string> | null;
  /** Merged into the node's props; a null value deletes that key. */
  props?: Record<string, unknown> | null;
}

export const SetValuesSchema: z.ZodType<SetValues> = serde(
  z.object({
    title: optString(),
    label: optString(),
    icon: optString(),
    description: optString(),
    params: stringMap().nullish(),
    props: valueMap().nullish(),
  }),
  { name: "SetValues" },
) as unknown as z.ZodType<SetValues>;

/** `SetValues::from(&LayoutNode)`. */
export function setValuesFrom(node: LayoutNode): SetValues {
  const values: SetValues = {};
  if (node.title != null) values.title = node.title;
  if (node.label != null) values.label = node.label;
  if (node.icon != null) values.icon = node.icon;
  if (node.description != null) values.description = node.description;
  if (node.params != null) values.params = { ...node.params };
  if (Object.keys(node.props).length > 0) values.props = cloneValue(node.props);
  return values;
}

export function serializeSetValues(values: SetValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (values.title != null) out.title = values.title;
  if (values.label != null) out.label = values.label;
  if (values.icon != null) out.icon = values.icon;
  if (values.description != null) out.description = values.description;
  if (values.params != null) out.params = sortedRecord(values.params, (v) => v);
  if (values.props != null) out.props = sortKeys(values.props);
  return out;
}

/**
 * One change to a layout. Addresses are `/`-joined `kind:id` segments (`space:ops/nav:tasks`,
 * `page:tasks/section:list`); `global`, `space` and `page` name the top-level lists.
 * Internally tagged on `op`; `move` and `add` carry their [`Placement`] as `place`, flattened on the wire.
 */
export type LayoutOp =
  | { op: "hide"; target: string }
  | { op: "show"; target: string }
  /** Sets display fields; `props` merge. */
  | { op: "set"; target: string; values: SetValues }
  /** Reorders a node, or moves it to another list of the same kind. */
  | { op: "move"; target: string; parent?: string | null; place: Placement }
  /** Inserts a node. An existing sibling with its id is updated instead, and moved when the op places it. */
  | { op: "add"; parent: string; node: LayoutNode; place: Placement }
  /** Deletes a node an overlay added; hides any other. */
  | { op: "remove"; target: string };

/** `#[serde(flatten)] place: Placement`. */
const flatPlace = () => serde(PlacementSchema, { flatten: true });

export const LayoutOpSchema: z.ZodType<LayoutOp> = serde(
  z.discriminatedUnion("op", [
    z.object({ op: z.literal("hide"), target: z.string() }),
    z.object({ op: z.literal("show"), target: z.string() }),
    z.object({ op: z.literal("set"), target: z.string(), values: SetValuesSchema }),
    z.object({ op: z.literal("move"), target: z.string(), parent: optString(), place: flatPlace() }),
    z.object({ op: z.literal("add"), parent: z.string(), node: LayoutNodeSchema, place: flatPlace() }),
    z.object({ op: z.literal("remove"), target: z.string() }),
  ]),
  { name: "LayoutOp" },
) as unknown as z.ZodType<LayoutOp>;

/** `LayoutOp::address`: the address the op names first, as warnings report it. */
export function layoutOpAddress(op: LayoutOp): string {
  return op.op === "add" ? op.parent : op.target;
}

/** The op's placement (`place`); empty for ops that have none. */
export function placementOf(op: LayoutOp): Placement {
  return op.op === "move" || op.op === "add" ? op.place : {};
}

export function serializeLayoutOp(op: LayoutOp): Record<string, unknown> {
  switch (op.op) {
    case "hide":
    case "show":
    case "remove":
      return { op: op.op, target: op.target };
    case "set":
      return { op: "set", target: op.target, values: serializeSetValues(op.values) };
    case "move": {
      const out: Record<string, unknown> = { op: "move", target: op.target };
      if (op.parent != null) out.parent = op.parent;
      return { ...out, ...serializePlacement(op.place) };
    }
    case "add":
      return { op: "add", parent: op.parent, node: serializeLayoutNode(op.node), ...serializePlacement(op.place) };
  }
}

// Overlays

/** Stored as text: `org`, `audience` or `person`. */
export type OverlayScope = "org" | "audience" | "person";

export const OverlayScopeSchema = serde(z.enum(["org", "audience", "person"]), { name: "OverlayScope" });

/** One overlay as a resolution input, in resolution order. */
export interface OverlayInput {
  slug: string;
  scope: OverlayScope;
  /** An `i64`: a `bigint` beyond 2^53. */
  revision: number | bigint;
  locked: boolean;
  ops: LayoutOp[];
}

export const OverlayInputSchema: z.ZodType<OverlayInput> = serde(
  z.object({
    slug: z.string(),
    scope: OverlayScopeSchema,
    revision: i64Exact(),
    locked: z.boolean(),
    ops: z.array(LayoutOpSchema),
  }),
  { name: "OverlayInput" },
) as unknown as z.ZodType<OverlayInput>;

export function serializeOverlayInput(o: OverlayInput): Record<string, unknown> {
  return {
    slug: o.slug,
    scope: o.scope,
    revision: intValue(o.revision),
    locked: o.locked,
    ops: o.ops.map(serializeLayoutOp),
  };
}

/** An org, audience or person overlay as stored. */
export interface Overlay {
  slug: string;
  name: string;
  scope: OverlayScope;
  audience: Audience;
  priority: number;
  enabled: boolean;
  /** Its hides stick against people's own overlays. */
  locked: boolean;
  ops: LayoutOp[];
  /** An `i64`: a `bigint` beyond 2^53. */
  revision: number | bigint;
  /** chrono's RFC 3339 text: `2026-12-19T10:00:00.123456Z`. */
  updated_at: string;
}

export const OverlaySchema: z.ZodType<Overlay> = serde(
  z.object({
    slug: z.string(),
    name: z.string(),
    scope: OverlayScopeSchema,
    audience: AudienceSchema,
    priority: i32(),
    enabled: z.boolean(),
    locked: z.boolean(),
    ops: z.array(LayoutOpSchema),
    revision: i64Exact(),
    updated_at: datetime(),
  }),
  { name: "Overlay" },
) as unknown as z.ZodType<Overlay>;

export function serializeOverlay(o: Overlay): Record<string, unknown> {
  return {
    slug: o.slug,
    name: o.name,
    scope: o.scope,
    audience: serializeAudience(o.audience),
    priority: o.priority,
    enabled: o.enabled,
    locked: o.locked,
    ops: o.ops.map(serializeLayoutOp),
    revision: intValue(o.revision),
    updated_at: o.updated_at,
  };
}

/** A bigint column (`int8`) as postgres.js may hand it over: a string, a bigint or a number (exact past 2^53). */
function int8(value: unknown): number | bigint {
  if (typeof value === "number") return value;
  let big: bigint;
  if (typeof value === "bigint") big = value;
  else if (typeof value === "string" && /^-?\d+$/.test(value)) big = BigInt(value);
  else throw new Error("mismatched types; Rust type `i64` is not compatible");
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

/** A column of a postgres.js row as the Rust type: a mismatch is sqlx's decode error for that column. */
function column<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`error occurred while decoding column "${name}": ${reason}`, { cause: error });
  }
}

function text(name: string, value: unknown): string {
  return column(name, () => {
    if (typeof value !== "string") throw new Error("mismatched types; Rust type `String` is not compatible");
    return value;
  });
}

function flag(name: string, value: unknown): boolean {
  return column(name, () => {
    if (typeof value !== "boolean") throw new Error("mismatched types; Rust type `bool` is not compatible");
    return value;
  });
}

const SCOPES: readonly string[] = ["org", "audience", "person"];

/**
 * `Overlay` as `sqlx::FromRow` reads it from a postgres.js row: `scope` as snake_case text, `audience` and `ops`
 * as `#[sqlx(json)]` (serde over the stored JSON, see [`fromJson`]), `updated_at` as timestamptz text.
 * Decoding failures throw sqlx's `error occurred while decoding column …` text.
 */
export function overlayFromRow(row: Record<string, unknown>): Overlay {
  const scope = text("scope", row.scope);
  return {
    slug: text("slug", row.slug),
    name: text("name", row.name),
    scope: column("scope", () => {
      if (!SCOPES.includes(scope)) throw new Error(`invalid value ${JSON.stringify(scope)} for enum OverlayScope`);
      return scope as OverlayScope;
    }),
    audience: column("audience", () => fromJson(AudienceSchema, row.audience)),
    priority: column("priority", () => {
      const n = row.priority;
      if (typeof n !== "number" || !Number.isInteger(n)) throw new Error("mismatched types; Rust type `i32` is not compatible");
      return n;
    }),
    enabled: flag("enabled", row.enabled),
    locked: flag("locked", row.locked),
    ops: column("ops", () => fromJson(z.array(LayoutOpSchema), row.ops)),
    revision: column("revision", () => int8(row.revision)),
    updated_at: column("updated_at", () => chronoTimestamp(text("updated_at", row.updated_at))),
  };
}

/** `PUT /api/v1/platform/layout/overlays/{slug}`: an org or audience overlay. */
export interface OverlayPut {
  name: string;
  scope: OverlayScope;
  audience: Audience;
  priority: number;
  enabled: boolean;
  locked: boolean;
  ops: LayoutOp[];
}

export const OverlayPutSchema: z.ZodType<OverlayPut> = serde(
  z.object({
    name: z.string(),
    scope: OverlayScopeSchema,
    audience: AudienceSchema.default(defaultAudience),
    priority: i32().default(0),
    enabled: z.boolean().default(true),
    locked: z.boolean().default(false),
    ops: z.array(LayoutOpSchema),
  }),
  { name: "OverlayPut" },
) as unknown as z.ZodType<OverlayPut>;

export function serializeOverlayPut(o: OverlayPut): Record<string, unknown> {
  return {
    name: o.name,
    scope: o.scope,
    audience: serializeAudience(o.audience),
    priority: o.priority,
    enabled: o.enabled,
    locked: o.locked,
    ops: o.ops.map(serializeLayoutOp),
  };
}

/** The layout inputs of one person: the base version, their overlays in order and the plugins that reach them. */
export interface LayoutInputs {
  /** Changes whenever any input changes. */
  revision: string;
  base_version: string;
  overlays: OverlayInput[];
  plugins: PluginInput[];
}

export const LayoutInputsSchema: z.ZodType<LayoutInputs> = serde(
  z.object({
    revision: z.string(),
    base_version: z.string(),
    overlays: z.array(OverlayInputSchema),
    plugins: z.array(PluginInputSchema),
  }),
  { name: "LayoutInputs" },
) as unknown as z.ZodType<LayoutInputs>;

export function serializeLayoutInputs(inputs: LayoutInputs): Record<string, unknown> {
  return {
    revision: inputs.revision,
    base_version: inputs.base_version,
    overlays: inputs.overlays.map(serializeOverlayInput),
    plugins: inputs.plugins.map(serializePluginInput),
  };
}

/** A person's own overlay. */
export interface MyOverlay {
  ops: LayoutOp[];
  /** An `i64`: a `bigint` beyond 2^53. */
  revision: number | bigint;
}

export const MyOverlaySchema: z.ZodType<MyOverlay> = serde(
  z.object({
    ops: z.array(LayoutOpSchema),
    revision: i64Exact().default(0n),
  }),
  { name: "MyOverlay" },
) as unknown as z.ZodType<MyOverlay>;

export function serializeMyOverlay(o: MyOverlay): Record<string, unknown> {
  return { ops: o.ops.map(serializeLayoutOp), revision: intValue(o.revision) };
}
