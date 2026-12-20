// The Tiptap schema mirror: `contract/docs/schema/schema.json` (owned by the editor), read at first use.
import { z } from "zod";
import * as json from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { ContentExpr } from "./content.ts";
import { isWhitespace, trim } from "./rs.ts";
import schemaText from "../../../../contract/docs/schema/schema.json" with { type: "text" };

/** The editor's schema file, embedded byte for byte. */
export const SCHEMA_JSON: string = schemaText as unknown as string;

/** `Ok(schema)` or `Err(message)` of the first load (`LazyLock<Result<Schema, String>>`). */
let loaded: { ok: Schema } | { err: string } | undefined;
let fallback: Schema | undefined;

function load(): { ok: Schema } | { err: string } {
  if (loaded === undefined) {
    try {
      loaded = { ok: Schema.parse(SCHEMA_JSON) };
    } catch (e) {
      loaded = { err: e instanceof Error ? e.message : String(e) };
    }
  }
  return loaded;
}

/** The schema every function in this library validates against. */
export function schema(): Schema {
  const s = load();
  return "ok" in s ? s.ok : fallbackSchema();
}

/** Why the embedded schema failed to load (`undefined` when it loaded); a test asserts `undefined`. */
export function schemaError(): string | undefined {
  const s = load();
  return "err" in s ? s.err : undefined;
}

/** The schema version this library embeds. Never write a Yjs doc for a client older than this (A1 deploy order). */
export function schemaVersion(): number {
  return schema().version;
}

function fallbackSchema(): Schema {
  if (fallback === undefined) {
    const minimal = `{"version":0,"topNode":"doc","nodes":[{"name":"doc","content":"block+","attrs":[]},
        {"name":"paragraph","group":"block","content":"inline*","attrs":[]},{"name":"text","group":"inline","attrs":[]}],"marks":[]}`;
    try {
      fallback = Schema.parse(minimal);
    } catch {
      fallback = Schema.default();
    }
  }
  return fallback;
}

/** Attr value types (serde camelCase names as in schema.json). */
export type AttrType =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "enum"
  | "uuid"
  | "url"
  | "date"
  | "integerArray";
export const AttrType = {
  String: "string",
  Integer: "integer",
  Number: "number",
  Boolean: "boolean",
  Enum: "enum",
  Uuid: "uuid",
  Url: "url",
  Date: "date",
  IntegerArray: "integerArray",
} as const satisfies Record<string, AttrType>;

const ATTR_TYPES = [
  "string",
  "integer",
  "number",
  "boolean",
  "enum",
  "uuid",
  "url",
  "date",
  "integerArray",
] as const satisfies readonly AttrType[];

/** The editor's HTML/clipboard element for a node or mark (`tag`, optional `data-type`). */
export interface DomSpec {
  tag: string;
  child: string | undefined;
  dataType: string | undefined;
}

/** One attribute rule from `schema.json`. */
export class AttrSpec {
  name = "";
  /** Attribute kind; `schema.json` names this field `type`. */
  kind: AttrType = "string";
  default: Json = null;
  nullable = false;
  required = false;
  values: string[] = [];
  pattern: string | undefined = undefined;
  schemes: string[] = [];
  /**
   * Link href for a `url` attr that accepts same-origin paths and fragments.
   * Paths begin with one slash; fragments begin with `#`.
   */
  relative = false;
  maxLength: number | undefined = undefined;
  min: number | undefined = undefined;
  max: number | undefined = undefined;
  /** Most items an `integerArray` holds. */
  maxItems: number | undefined = undefined;
  /** An `integerArray` holds exactly as many items as this other attr of the node (`colwidth`: `colspan`). */
  lengthEquals: string | undefined = undefined;
  /** A string that fails `pattern` but passes it once ASCII-lowercased is stored lowercased (`mention.id`). */
  lowercase = false;
  /** Required only while this other attr of the node is absent or null (`mention.email` without an `id`). */
  requiredWithout: string | undefined = undefined;
  /** Input may carry it, but no write or derive keeps it (`mention.email`: `normalizeMentions`). */
  stripOnWrite = false;
  regex: RegExp | undefined = undefined;

  constructor(init: Partial<AttrSpec> = {}) {
    Object.assign(this, init);
  }

  /** What a node missing this attr needs, for messages: "`pageId`", or "`id` or `email`" for a `requiredWithout`. */
  needed(): string {
    return attrNeeded(this);
  }

  /** `AttrSpec::clone` (the compiled regex is shared; it is stateless without the `g`/`y` flags). */
  clone(): AttrSpec {
    return new AttrSpec({
      ...this,
      default: json.clone(this.default),
      values: [...this.values],
      schemes: [...this.schemes],
    });
  }
}

/** `AttrSpec::needed`: "`pageId`", or "`id` or `email`" for a `requiredWithout`. */
export function attrNeeded(a: AttrSpec): string {
  return a.requiredWithout !== undefined ? `\`${a.requiredWithout}\` or \`${a.name}\`` : `\`${a.name}\``;
}

/**
 * Finds the first attr in `specs` that is absent or null in `attrs` and is required or depends on another absent attr.
 * Readers, writers and repairs use the owning node's spec for this rule.
 */
function firstMissing(specs: readonly AttrSpec[], attrs: JsonObject): AttrSpec | undefined {
  const unset = (name: string): boolean => {
    const v = json.get(attrs, name);
    return v === undefined || v === null;
  };
  return specs.find(
    (a) => unset(a.name) && (a.required || (a.requiredWithout !== undefined && unset(a.requiredWithout))),
  );
}

export class NodeSpec {
  name: string;
  groups: string[];
  content: ContentExpr | undefined;
  inline: boolean;
  atom: boolean;
  code: boolean;
  /** Carries the stable `blockId` attr (at any depth). */
  blockId: boolean;
  /** Marks allowed on this node's inline content; `undefined` means all. */
  marks: number[] | undefined;
  attrs: AttrSpec[];
  dom: DomSpec | undefined;

  constructor(init: {
    name: string;
    groups: string[];
    content: ContentExpr | undefined;
    inline: boolean;
    atom: boolean;
    code: boolean;
    blockId: boolean;
    marks: number[] | undefined;
    attrs: AttrSpec[];
    dom: DomSpec | undefined;
  }) {
    this.name = init.name;
    this.groups = init.groups;
    this.content = init.content;
    this.inline = init.inline;
    this.atom = init.atom;
    this.code = init.code;
    this.blockId = init.blockId;
    this.marks = init.marks;
    this.attrs = init.attrs;
    this.dom = init.dom;
  }

  isText(): boolean {
    return this.name === "text";
  }

  isLeaf(): boolean {
    return this.content === undefined;
  }

  attr(name: string): AttrSpec | undefined {
    return this.attrs.find((a) => a.name === name);
  }

  /**
   * The attr that makes `attrs` (a node's attrs, cleaned) incomplete, if any: `validate` refuses such a node,
   * readers drop a block or read an inline atom as its text.
   */
  missingRequired(attrs: JsonObject): AttrSpec | undefined {
    return firstMissing(this.attrs, attrs);
  }

  /** True when a node of this type can be incomplete (with no attrs set it is): the fast paths skip the rest. */
  hasRequired(): boolean {
    return this.missingRequired({}) !== undefined;
  }

  /** True when the content expression admits text or inline nodes. */
  inlineContent(s: Schema): boolean {
    const c = this.content;
    return c !== undefined && c.allowed.some((t) => s.nodes[t]?.inline === true);
  }

  allowsMark(mark: number): boolean {
    return this.marks === undefined || this.marks.includes(mark);
  }
}

export class MarkSpec {
  name: string;
  attrs: AttrSpec[];
  /** Marks this mark cannot coexist with. */
  excludes: number[];
  dom: DomSpec | undefined;

  constructor(name: string, attrs: AttrSpec[], excludes: number[], dom: DomSpec | undefined) {
    this.name = name;
    this.attrs = attrs;
    this.excludes = excludes;
    this.dom = dom;
  }

  attr(name: string): AttrSpec | undefined {
    return this.attrs.find((a) => a.name === name);
  }

  /** `NodeSpec.missingRequired` for a mark's attrs (`link` needs its `href`). */
  missingRequired(attrs: JsonObject): AttrSpec | undefined {
    return firstMissing(this.attrs, attrs);
  }
}

interface RawSchema {
  version: number;
  topNode: string;
  yjs: { fragment: string } | undefined;
  nodes: RawNode[];
  marks: RawMark[];
}

interface RawNode {
  name: string;
  group: string | undefined;
  content: string | undefined;
  marks: string | undefined;
  inline: boolean;
  atom: boolean;
  code: boolean;
  blockId: boolean;
  dom: DomSpec | undefined;
  attrs: AttrSpec[];
}

interface RawMark {
  name: string;
  excludes: string | undefined;
  dom: DomSpec | undefined;
  attrs: AttrSpec[];
}

/** The parsed schema and its node and mark lookup methods. */
export class Schema {
  version = 0;
  /** The Yjs fragment name (`default`). */
  fragment = "";
  top = 0;
  nodes: NodeSpec[] = [];
  marks: MarkSpec[] = [];
  private nodeIndex = new Map<string, number>();
  private markIndex = new Map<string, number>();

  /** `Schema::default()`: empty. */
  static default(): Schema {
    return new Schema();
  }

  /** Parses a schema file and reports parse errors with string messages. */
  static parse(src: string): Schema {
    let raw: RawSchema;
    try {
      raw = rawSchema(json.parse(src));
    } catch (e) {
      throw new Error(`schema.json: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    const s = new Schema();
    s.version = raw.version;
    s.fragment = raw.yjs === undefined ? "default" : raw.yjs.fragment;
    for (const n of raw.nodes) {
      s.nodeIndex.set(n.name, s.nodes.length);
      s.nodes.push(nodeHead(n));
    }
    for (const m of raw.marks) {
      s.markIndex.set(m.name, s.marks.length);
      const attrs = compileAttrs(m.attrs);
      s.marks.push(new MarkSpec(m.name, attrs, [], m.dom));
    }
    const top = s.nodeIndex.get(raw.topNode);
    if (top === undefined) throw new Error("schema.json: topNode is not a node");
    s.top = top;
    s.linkMarks(raw.marks);
    s.linkNodes(raw.nodes);
    return s;
  }

  private linkMarks(raw: readonly RawMark[]): void {
    raw.forEach((m, i) => {
      let excludes: number[];
      if (m.excludes === undefined) {
        excludes = [i];
      } else {
        const list = this.markList(m.excludes);
        if (list === undefined) throw new Error(`mark ${m.name}: bad excludes`);
        excludes = list;
      }
      const spec = this.marks[i];
      if (spec !== undefined) spec.excludes = excludes;
    });
  }

  private linkNodes(raw: readonly RawNode[]): void {
    raw.forEach((n, i) => {
      if (n.content !== undefined) {
        let c: ContentExpr;
        try {
          c = ContentExpr.compile(n.content, (name) => this.resolve(name));
        } catch (e) {
          throw new Error(`node ${n.name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        const spec = this.nodes[i];
        if (spec !== undefined) spec.content = c;
      }
    });
    raw.forEach((n, i) => {
      const marks = this.nodeMarks(i, n.marks);
      if (marks === null) throw new Error(`node ${n.name}: bad marks`);
      const spec = this.nodes[i];
      if (spec !== undefined) spec.marks = marks;
    });
  }

  /** `null`: no match; `undefined`: all marks; a list: those marks. */
  private nodeMarks(i: number, spec: string | undefined): number[] | undefined | null {
    if (spec === "_") return undefined;
    if (spec !== undefined) return this.markList(spec) ?? null;
    if (this.nodes[i]?.inlineContent(this) === true) return undefined;
    return [];
  }

  /** Resolves a space-separated list of mark names (`_` = all). */
  private markList(list: string): number[] | undefined {
    if (trim(list) === "_") return this.marks.map((_, i) => i);
    const out: number[] = [];
    for (const n of splitWhitespace(list)) {
      const i = this.markIndex.get(n);
      if (i === undefined) return undefined;
      out.push(i);
    }
    return out;
  }

  /** A node name or group name → the node types it stands for (schema order). */
  resolve(name: string): number[] | undefined {
    const i = this.nodeIndex.get(name);
    if (i !== undefined) return [i];
    const group: number[] = [];
    this.nodes.forEach((n, j) => {
      if (n.groups.includes(name)) group.push(j);
    });
    return group.length === 0 ? undefined : group;
  }

  node(name: string): [number, NodeSpec] | undefined {
    const i = this.nodeIndex.get(name);
    if (i === undefined) return undefined;
    const n = this.nodes[i];
    return n === undefined ? undefined : [i, n];
  }

  /** The name of the top node type. */
  topName(): string {
    return this.nodes[this.top]?.name ?? "";
  }

  mark(name: string): [number, MarkSpec] | undefined {
    const i = this.markIndex.get(name);
    if (i === undefined) return undefined;
    const m = this.marks[i];
    return m === undefined ? undefined : [i, m];
  }

  nodeNames(): string[] {
    return this.nodes.map((n) => n.name);
  }

  markNames(): string[] {
    return this.marks.map((m) => m.name);
  }

  /** True when node type `name` carries a `blockId`. */
  hasBlockId(name: string): boolean {
    return this.node(name)?.[1].blockId === true;
  }
}

/** `str::split_whitespace` (Unicode `White_Space`). */
function splitWhitespace(s: string): string[] {
  const out: string[] = [];
  let word = "";
  for (const c of s) {
    if (isWhitespace(c)) {
      if (word !== "") out.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word !== "") out.push(word);
  return out;
}

function nodeHead(n: RawNode): NodeSpec {
  return new NodeSpec({
    name: n.name,
    groups: splitWhitespace(n.group ?? ""),
    content: undefined,
    inline: n.inline || n.name === "text",
    atom: n.atom,
    code: n.code,
    blockId: n.blockId,
    marks: undefined,
    attrs: compileAttrs(n.attrs),
    dom: n.dom,
  });
}

function compileAttrs(attrs: readonly AttrSpec[]): AttrSpec[] {
  const unknown = (o: string): boolean => !attrs.some((b) => b.name === o);
  const badLen = attrs.find((a) => a.lengthEquals !== undefined && unknown(a.lengthEquals));
  if (badLen !== undefined) {
    throw new Error(`attr ${badLen.name}: lengthEquals names no attr of its owner`);
  }
  const badWithout = attrs.find((a) => a.requiredWithout !== undefined && !pairsWith(attrs, a, a.requiredWithout));
  if (badWithout !== undefined) {
    throw new Error(
      `attr ${badWithout.name}: requiredWithout names no other attr of its owner, or it is required`,
    );
  }
  return attrs.map((a0) => {
    const a = a0.clone();
    if (a.pattern !== undefined) {
      try {
        a.regex = compilePattern(a.pattern);
      } catch (e) {
        throw new Error(`attr ${a.name}: bad pattern: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    }
    return a;
  });
}

/**
 * `a.requiredWithout = other` is valid when `other` is a distinct attr of the same owner and `a` is optional.
 */
function pairsWith(attrs: readonly AttrSpec[], a: AttrSpec, other: string): boolean {
  return !a.required && other !== a.name && attrs.some((b) => b.name === other);
}

/**
 * Compiles schema patterns to JS `RegExp` with Rust `regex` semantics and stateless search.
 * The `u` flag matches code points. Unicode-aware Perl classes and `.` are expanded because JS interprets `\d`,
 * `\w`, `\s` and `.` differently.
 * Without multiline mode, `^` and `$` anchor at the text ends in both engines.
 * Patterns in `schema.json` use ASCII classes, `{m,n}` and anchors.
 */
export function compilePattern(p: string): RegExp {
  const word = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}";
  let out = "";
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "\\" && i + 1 < p.length) {
      const e = p[i + 1] as string;
      i++;
      if (e === "d") out += "\\p{Nd}";
      else if (e === "D") out += "\\P{Nd}";
      else if (e === "s") out += "\\p{White_Space}";
      else if (e === "S") out += "\\P{White_Space}";
      else if (e === "w") out += inClass ? word : `[${word}]`;
      else if (e === "W") {
        if (inClass) throw new Error("`\\W` inside a class has no JS spelling here");
        out += `[^${word}]`;
      } else out += `\\${e}`;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      out += c;
      continue;
    }
    if (c === "[") {
      inClass = true;
      out += c;
      if (p[i + 1] === "^") {
        out += "^";
        i++;
      }
      if (p[i + 1] === "]") {
        out += "\\]";
        i++;
      }
      continue;
    }
    out += c === "." ? "[^\\n]" : c;
  }
  return new RegExp(out, "u");
}

// schema.json read with zod: the shape serde's derive read (unknown fields ignored, `#[serde(default)]` fields may be
// absent, an `Option` may be `null`).

/** `Option<String>` with `#[serde(default)]`: missing or `null` is `None`. */
const optStr = () => z.string().nullish().transform(noneIfNull);
/** `bool` with `#[serde(default)]`. */
const flag = () => z.boolean().default(false);
/** `Vec<String>` with `#[serde(default)]`. */
const strs = () => z.array(z.string()).default(emptyStrs);
/** `Option<usize>` with `#[serde(default)]`: a non-negative integer (never a float). */
const optUsize = () => z.int().min(0).nullish().transform(noneIfNull);
/** `Option<f64>` with `#[serde(default)]`: any JSON number. */
const optF64 = () => z.custom<number>(isJsonNumber).nullish().transform(f64OrNone);

function noneIfNull<T>(v: T | null | undefined): T | undefined {
  return v ?? undefined;
}

function emptyStrs(): string[] {
  return [];
}

function isJsonNumber(v: unknown): boolean {
  return json.isNumber(v as Json);
}

function f64OrNone(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : json.asF64(v as Json);
}

/** `default: Value` with `#[serde(default)]`: missing is `null`; the value is a deep copy. */
function defaultValue(v: unknown): Json {
  return v === undefined ? null : json.clone(v as Json);
}

const DOM_SPEC = z
  .object({ tag: z.string(), child: optStr(), "data-type": optStr() })
  .transform((d): DomSpec => ({ tag: d.tag, child: d.child, dataType: d["data-type"] }));

const ATTR_SPEC = z
  .object({
    name: z.string(),
    type: z.enum(ATTR_TYPES),
    default: z.unknown().optional().transform(defaultValue),
    nullable: flag(),
    required: flag(),
    values: strs(),
    pattern: optStr(),
    schemes: strs(),
    relative: flag(),
    maxLength: optUsize(),
    min: optF64(),
    max: optF64(),
    maxItems: optUsize(),
    lengthEquals: optStr(),
    lowercase: flag(),
    requiredWithout: optStr(),
    stripOnWrite: flag(),
  })
  .transform(
    (a) =>
      new AttrSpec({
        name: a.name,
        kind: a.type,
        default: a.default,
        nullable: a.nullable,
        required: a.required,
        values: a.values,
        pattern: a.pattern,
        schemes: a.schemes,
        relative: a.relative,
        maxLength: a.maxLength,
        min: a.min,
        max: a.max,
        maxItems: a.maxItems,
        lengthEquals: a.lengthEquals,
        lowercase: a.lowercase,
        requiredWithout: a.requiredWithout,
        stripOnWrite: a.stripOnWrite,
        regex: undefined,
      }),
  );

const attrSpecs = () => z.array(ATTR_SPEC).default(() => []);
const optDom = () => DOM_SPEC.nullish().transform(noneIfNull);

const RAW_NODE = z
  .object({
    name: z.string(),
    group: optStr(),
    content: optStr(),
    marks: optStr(),
    inline: flag(),
    atom: flag(),
    code: flag(),
    blockId: flag(),
    dom: optDom(),
    attrs: attrSpecs(),
  })
  .transform(
    (n): RawNode => ({
      name: n.name,
      group: n.group,
      content: n.content,
      marks: n.marks,
      inline: n.inline,
      atom: n.atom,
      code: n.code,
      blockId: n.blockId,
      dom: n.dom,
      attrs: n.attrs,
    }),
  );

const RAW_MARK = z
  .object({ name: z.string(), excludes: optStr(), dom: optDom(), attrs: attrSpecs() })
  .transform((m): RawMark => ({ name: m.name, excludes: m.excludes, dom: m.dom, attrs: m.attrs }));

const RAW_SCHEMA = z
  .object({
    version: z.int().min(0).default(0),
    topNode: z.string(),
    yjs: z.object({ fragment: z.string() }).nullish(),
    nodes: z.array(RAW_NODE),
    marks: z.array(RAW_MARK).default(() => []),
  })
  .transform(
    (r): RawSchema => ({
      version: r.version,
      topNode: r.topNode,
      yjs: r.yjs === null || r.yjs === undefined ? undefined : { fragment: r.yjs.fragment },
      nodes: r.nodes,
      marks: r.marks,
    }),
  );

/** The raw schema file (throws with zod's message). */
function rawSchema(v: Json): RawSchema {
  const r = RAW_SCHEMA.safeParse(v);
  if (!r.success) throw new Error(z.prettifyError(r.error), { cause: r.error });
  return r.data;
}

export type { JsonObject };
