// Wire shapes of `/api/v1/platform/*` and the generated `/api/v1/x/<slug>` routes. Field names are the server's.

/** Who something reaches: everyone signed in, listed people (emails), realm roles or groups. */
export interface Audience {
  everyone: boolean;
  people: string[];
  roles: string[];
  groups: string[];
}

export const emptyAudience = (): Audience => ({ everyone: false, people: [], roles: [], groups: [] });

// ---------- config APIs ----------

export const API_SCHEMA = "omegastar-api/1";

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
  | "array"
  | "object";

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
  "object",
];

export interface FieldSchema {
  type: FieldType;
  title?: string;
  description?: string;
  required?: boolean;
  /** A literal, or `$actor`, `$now`, `$today`. */
  default?: unknown;
  max?: number;
  min?: number;
  pattern?: string;
  /** `enum` values. */
  values?: string[];
  /** `ref` target: `collection:<name>` in the same API, or an entity kind. */
  to?: string;
  items?: FieldSchema;
  fields?: Record<string, FieldSchema>;
}

export interface UniqueRule {
  name: string;
  fields: string[];
}

export interface Rules {
  unique?: UniqueRule[];
  immutable?: string[];
  append_only?: boolean;
  no_delete?: boolean;
}

export interface Collection {
  title: string;
  description?: string;
  fields: Record<string, FieldSchema>;
  filters?: string[];
  search?: string[];
  title_field?: string;
  rules?: Rules;
}

export type ApiStatus = "draft" | "live" | "archived";

export interface ApiAccess {
  read: Audience;
  write: Audience;
}

export interface ApiSpec {
  schema: string;
  slug: string;
  title: string;
  description?: string;
  status: ApiStatus;
  access?: ApiAccess;
  collections: Record<string, Collection>;
  endpoints?: Record<string, unknown>;
}

export interface ApiSummary {
  slug: string;
  title: string;
  description?: string;
  status: ApiStatus;
  revision: number;
  collections: string[];
  endpoints?: string[];
}

export interface ApiDetail {
  spec: ApiSpec;
  revision: number;
}

export interface SpecIssue {
  path: string;
  code: string;
  message: string;
  hint?: string;
}

export interface ApiValidation {
  ok: boolean;
  errors: SpecIssue[];
  warnings: SpecIssue[];
}

/** Fields every stored record carries. */
export interface RecordMeta {
  id: string;
  created_at?: string;
  updated_at?: string;
}

export type ApiRecord = RecordMeta & Record<string, unknown>;

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export type BatchOp =
  | { op: "create"; collection: string; ref?: string; data: Record<string, unknown> }
  | { op: "update"; collection: string; id: string; patch: Record<string, unknown> }
  | { op: "delete"; collection: string; id: string };

// ---------- layout ----------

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

// ---------- plugins ----------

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

export interface PlatformSettings {
  plugins?: { url_hosts?: string[] };
  [section: string]: unknown;
}
