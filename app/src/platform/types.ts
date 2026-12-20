// Wire shapes of `/api/v1/platform/*` and the generated `/api/v1/x/<slug>` routes. Field names are the server's.

/** Who something reaches: everyone signed in, listed people (emails), realm roles or groups. */
export interface Audience {
  everyone: boolean;
  people: string[];
  roles: string[];
  groups: string[];
}

export const emptyAudience = (): Audience => ({ everyone: false, people: [], roles: [], groups: [] });


export type FieldType =
  | "string"
  | "text"
  | "integer"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  | "enum"
  | "ref"
  | "person"
  | "json"
  | "array";

export const FIELD_TYPES: readonly FieldType[] = [
  "string",
  "text",
  "integer",
  "number",
  "boolean",
  "date",
  "datetime",
  "enum",
  "ref",
  "person",
  "json",
  "array",
];

/** A server-assigned number rendered into `format` at `{n}`, zero-padded to `pad` digits. */
export interface Sequence {
  format: string;
  pad?: number;
  start?: number;
}

/** A field's type and that type's own keys. */
export interface FieldKind {
  type: FieldType;
  max?: number;
  min?: number;
  /** `enum` values. */
  values?: string[];
  /** `ref`: the slug of the config API whose record id this holds. */
  to?: string;
  /** `array`: the items' type. */
  items?: FieldKind;
  /** `string`: assigned by the server on create. */
  sequence?: Sequence;
}

export interface FieldSchema extends FieldKind {
  title?: string;
  description?: string;
  required?: boolean;
  /** A literal, or `$actor`, `$now`, `$today`. */
  default?: unknown;
  /** Renames the stored field of this name instead of adding a new one. */
  from?: string;
}

export interface UniqueRule {
  name: string;
  fields: string[];
}

export interface Transition {
  initial?: string[];
  allowed: Record<string, string[]>;
}

export interface Rules {
  unique?: UniqueRule[];
  immutable?: string[];
  transitions?: Record<string, Transition>;
  append_only?: boolean;
  no_delete?: boolean;
}

/** A config API: one record type with typed fields, served at `/api/v1/x/<slug>`. */
export interface ApiSpec {
  title: string;
  description?: string;
  fields: Record<string, FieldSchema>;
  /** The string, text or enum fields `q` searches; all of them when empty. */
  search?: string[];
  title_field?: string;
  rules?: Rules;
}

/** The record type the no-code views and forms work from: an API's spec. */
export type Collection = ApiSpec;

export type ApiStatus = "live" | "archived";

export interface ApiDetail {
  slug: string;
  status: ApiStatus;
  revision: number;
  spec: ApiSpec;
  created_at: string;
  updated_at: string;
}

/** One step of the table change a save makes. */
export type TableChange =
  | { op: "create_table" }
  | { op: "add_column"; field: string; column_type: string }
  | { op: "rename_column"; from: string; to: string }
  | { op: "drop_column"; field: string }
  | { op: "create_unique"; name: string; fields: string[] }
  | { op: "drop_unique"; name: string };

export interface Saved {
  api: ApiDetail;
  changes: TableChange[];
}

export interface SpecIssue {
  path: string;
  reason: string;
}

export interface ApiValidation {
  ok: boolean;
  issues: SpecIssue[];
  changes: TableChange[];
}

/** Fields every stored record carries. */
export interface RecordMeta {
  id: string;
  created_at?: string;
  updated_at?: string;
  created_by?: string | null;
  updated_by?: string | null;
}

export type ApiRecord = RecordMeta & Record<string, unknown>;

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export type QueryOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "contains" | "starts_with" | "is_null" | "not_null";

export interface Condition {
  field: string;
  op: QueryOp;
  value?: unknown;
}

/** `POST /api/v1/x/<slug>/_query`. */
export interface QueryBody {
  where: Condition[];
  q?: string;
  sort?: string;
  limit?: number;
  cursor?: string;
}

export type BatchOp =
  | { op: "create"; data: Record<string, unknown>; ref?: string }
  | { op: "update"; id: string; patch: Record<string, unknown>; expect?: Record<string, unknown> }
  | { op: "delete"; id: string; expect?: Record<string, unknown> };


/** One node of the layout tree: spaces hold `nav`, pages hold `sections`, sections hold `children`. */
export interface LayoutNode {
  id: string;
  kind?: string;
  title?: string;
  label?: string;
  icon?: string;
  description?: string;
  /** Nav entries: the page id they open. */
  page?: string;
  /** Spaces: the page they land on. */
  home?: string;
  /** Pages and sections: `os.<name>` or `plugin:<plugin-id>/<expose>`. */
  component?: string;
  /** Pages: `builtin` | `config` | `plugin`. */
  source?: string;
  plugin?: string;
  hidden?: boolean;
  locked?: boolean;
  params?: Record<string, string>;
  props?: Record<string, unknown>;
  nav?: LayoutNode[];
  sections?: LayoutNode[];
  children?: LayoutNode[];
}

export interface LayoutWarning {
  overlay: string;
  op: number;
  code: string;
  target: string;
}

export interface Layout {
  schema: string;
  revision: string;
  base: string;
  global: LayoutNode[];
  spaces: LayoutNode[];
  pages: Record<string, LayoutNode>;
  warnings: LayoutWarning[];
}

export interface Placement {
  before?: string;
  after?: string;
  index?: number;
}

export interface SetValues {
  title?: string;
  label?: string;
  icon?: string;
  description?: string;
  params?: Record<string, string>;
  props?: Record<string, unknown>;
}

export type LayoutOp =
  | { op: "hide"; target: string }
  | { op: "show"; target: string }
  | { op: "set"; target: string; values: SetValues }
  | ({ op: "move"; target: string; parent?: string } & Placement)
  | ({ op: "add"; parent: string; node: LayoutNode } & Placement)
  | { op: "remove"; target: string };

export type OverlayScope = "org" | "audience" | "person";

/** One overlay as a resolution input, in resolution order. */
export interface OverlayInput {
  slug: string;
  scope: OverlayScope;
  revision: number;
  locked: boolean;
  ops: LayoutOp[];
}

/** An org or audience overlay as admins manage it. */
export interface Overlay {
  slug: string;
  name: string;
  scope: OverlayScope;
  audience: Audience;
  priority: number;
  enabled: boolean;
  locked: boolean;
  ops: LayoutOp[];
  revision: number;
  updated_at?: string;
}

export interface OverlayPut {
  name: string;
  scope: OverlayScope;
  audience?: Audience;
  priority?: number;
  enabled?: boolean;
  locked?: boolean;
  ops: LayoutOp[];
  note?: string;
}


export type ExposeKind = "page" | "section" | "widget";

export interface PluginRemote {
  name: string;
  entry: string;
}

export interface ContributedSpace {
  id: string;
  name: string;
  icon?: string;
  /** A page id of the same plugin. */
  home: string;
  index?: number;
  /** Its own collapsible sidebar group (`true`) or a titled list under More (`false`); see `spacesOf`. */
  group?: boolean | null;
}

export interface PluginContributes {
  spaces?: ContributedSpace[];
  pages?: { id: string; title: string; icon?: string; component: string }[];
  nav?: { space: string; page: string; label?: string; icon?: string; index?: number }[];
}

export type PluginStatus = "available" | "installed" | "update" | "dismissed";

/** One plugin in the caller's layout inputs. */
export interface PluginInput {
  id: string;
  version: string;
  digest: string;
  remote: PluginRemote;
  exposes: Record<string, { kind: ExposeKind }>;
  contributes: PluginContributes;
  settings: Record<string, unknown>;
  status: PluginStatus;
}

export interface LayoutInputs {
  revision: string;
  base_version: string;
  overlays: OverlayInput[];
  plugins: PluginInput[];
}

export interface PluginVersion {
  version: string;
  digest: string;
  source: { kind: "upload" | "url"; url?: string };
  created_at: string;
}

export interface PluginSummary {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  enabled: boolean;
  audience: Audience;
  current_version: string | null;
  status?: PluginStatus;
  contributes?: PluginContributes;
  versions?: PluginVersion[];
}

export interface PluginPut {
  name: string;
  description?: string;
  icon?: string;
}

export interface PluginPatch {
  enabled?: boolean;
  audience?: Audience;
  current_version?: string;
}

export interface PluginIngest {
  version: string;
  digest: string;
  warnings?: string[];
}

export interface Setting {
  key: string;
  value: unknown;
}
