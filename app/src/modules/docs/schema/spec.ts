// Typed view of schema.json, the single source of truth for nodes, marks and attrs (mirrored by docmodel).
import raw from "../../../../../contract/docs/schema/schema.json";

export type AttrType = "string" | "integer" | "number" | "boolean" | "enum" | "uuid" | "url" | "date" | "integerArray";

export interface AttrSpec {
  name: string;
  type: AttrType;
  default: unknown;
  nullable?: boolean;
  required?: boolean;
  /** Input may carry it, but no write or derive keeps it: the server drops it, and so does every node the editor
   * builds (mention.email, API.md §8). The sanitizer ignores it. */
  stripOnWrite?: boolean;
  values?: string[];
  pattern?: string;
  schemes?: string[];
  /** url: also a same-origin path (`/d/…`, never `//host` or `/\host`) or a fragment (`#b-…`). */
  relative?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  /** integerArray: at most this many items. */
  maxItems?: number;
  /** integerArray: exactly as many items as this other attr of the node says (colwidth: one per spanned column). */
  lengthEquals?: string;
  /** string: a value whose ASCII lower case passes the checks is stored lower-cased (mention.id: one stored form). */
  lowercase?: boolean;
}

export interface DomSpec {
  tag: string;
  child?: string;
  "data-type"?: string;
}

export interface NodeSpecJson {
  name: string;
  group?: string;
  content?: string;
  marks?: string;
  inline?: boolean;
  atom?: boolean;
  code?: boolean;
  blockId?: boolean;
  dom?: DomSpec;
  attrs: AttrSpec[];
}

export interface MarkSpecJson {
  name: string;
  inclusive?: boolean;
  excludes?: string;
  dom?: DomSpec;
  attrs: AttrSpec[];
}

export interface DocSchemaJson {
  name: string;
  version: number;
  topNode: string;
  yjs: { fragment: string; binding: string };
  blockId: { attr: string; pattern: string; generate: { alphabet: string; length: number }; policy: string };
  anchors: { heading: string; block: string };
  tokens: Record<string, string[]>;
  groups: Record<string, string>;
  nodes: NodeSpecJson[];
  marks: MarkSpecJson[];
}

export const schemaJson = raw as DocSchemaJson;

export const SCHEMA_VERSION = schemaJson.version;
export const FRAGMENT = schemaJson.yjs.fragment;
export const BLOCK_ID_ATTR = "blockId";
export const BLOCK_ID_RE = new RegExp(schemaJson.blockId.pattern);

/** Node types that carry a stable blockId (at any depth). */
export const BLOCK_ID_TYPES: ReadonlySet<string> = new Set(schemaJson.nodes.filter((n) => n.blockId).map((n) => n.name));

export const nodeSpec = (name: string): NodeSpecJson | undefined => schemaJson.nodes.find((n) => n.name === name);
export const markSpec = (name: string): MarkSpecJson | undefined => schemaJson.marks.find((m) => m.name === name);

/** Default attrs of a node or mark type, as the editor and server fill them. */
export function defaultAttrs(spec: { attrs: AttrSpec[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of spec.attrs) out[a.name] = a.default;
  return out;
}

const ALPHABET = schemaJson.blockId.generate.alphabet;
const ID_LEN = schemaJson.blockId.generate.length;

/** A fresh blockId: 10 chars of [0-9a-z] from the platform CSPRNG. */
export function newBlockId(): string {
  const bytes = new Uint8Array(ID_LEN);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
  return id;
}
