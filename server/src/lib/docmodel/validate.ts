// Strict validation of `ProseMirror` JSON from REST/MCP callers: unknown or malformed content is refused.
import * as attrs from "./attrs.ts";
import { IdFiller } from "./ids.ts";
import * as json from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { Doc, Mark, Node, SchemaError, SchemaErrorCode as Code } from "./model.ts";
import { fixupTree, mergeText, sortMarks } from "./norm.ts";
import { schema } from "./schema.ts";
import type { AttrSpec, Schema } from "./schema.ts";
import { MAX_DEPTH, MAX_NODES, MAX_TEXT } from "./limits.ts";
import { utf8Len } from "./rs.ts";
import { dropFlat, hasNul, nestsWithin } from "./validate/json.ts";

export { MAX_DEPTH, MAX_NODES, MAX_TABLE_CELLS, MAX_TEXT } from "./limits.ts";

/**
 * Valid documents need at most two JSON levels per node, plus marks and attr values.
 * Deeper input is refused before traversal and dropped without recursion.
 */
const MAX_JSON_DEPTH = 2 * MAX_DEPTH + 8;

/**
 * A JSON object being taken apart (Rust's owned `Map` that `remove` consumes): the input itself is never mutated.
 */
type Fields = Map<string, Json>;

function fields(o: JsonObject): Fields {
  const m: Fields = new Map();
  for (const k of Object.keys(o)) m.set(k, o[k] as Json);
  return m;
}

function take(m: Fields, key: string): Json | undefined {
  const v = m.get(key);
  m.delete(key);
  return v;
}

/** The first remaining key in `BTreeMap` order. */
function firstKey(m: Fields): string | undefined {
  let best: string | undefined;
  for (const k of m.keys()) if (best === undefined || json.cmpStr(k, best) < 0) best = k;
  return best;
}

/** Validates a whole document (`{"type":"doc",...}`), sanitizes URLs and fills block ids; throws `SchemaError`. */
export function validate(input: Json): Doc {
  const value = shallow(input, "");
  const s = schema();
  const v = new Validator(s);
  const root = v.node(value, "", 1);
  if (root.type !== s.topName()) {
    throw new SchemaError(Code.BadContent, "", `the root must be \`${s.topName()}\``);
  }
  fixupTree(root);
  checkTree(s, root, "");
  IdFiller.default().fill(s, root);
  return new Doc(root);
}

/** Validates a list of blocks to be placed in `parent` (a node type name); used by block ops. Throws `SchemaError`. */
export function validateBlocks(blocks: Json[], path: string): Node[] {
  const list = shallow(blocks, path);
  if (!Array.isArray(list)) return [];
  const v = new Validator(schema());
  const out: Node[] = [];
  list.forEach((b, i) => {
    const p = `${path}/${i}`;
    const n = v.node(b, p, 2);
    fixupTree(n);
    checkTree(v.s, n, p);
    out.push(n);
  });
  return out;
}

class Validator {
  nodes = 0;
  text = 0;
  constructor(readonly s: Schema) {}

  node(value: Json, path: string, depth: number): Node {
    this.budget(path, depth);
    if (!json.isObject(value)) throw new SchemaError(Code.NotANode, path, "expected a node object");
    const obj = fields(value);
    const kind = takeStr(obj, "type");
    if (kind === undefined) throw new SchemaError(Code.NotANode, path, "missing `type`");
    if (kind.includes("\0")) throw nul(path, "`type`");
    const found = this.s.node(kind);
    if (found === undefined) throw new SchemaError(Code.UnknownNode, path, `unknown node \`${kind}\``);
    if (found[1].isText()) return this.textNode(obj, path);
    return this.element(kind, obj, path, depth);
  }

  element(kind: string, obj: Fields, path: string, depth: number): Node {
    const found = this.s.node(kind);
    if (found === undefined) throw new SchemaError(Code.UnknownNode, path, "unknown node");
    const spec = found[1];
    const a = Validator.attrs(kind, spec.attrs, take(obj, "attrs"), path);
    const marks = this.marks(take(obj, "marks"), path);
    if (marks.length > 0 && !spec.inline) {
      throw new SchemaError(Code.BadMarks, path, "only inline nodes carry marks");
    }
    const content = this.children(kind, take(obj, "content"), path, depth);
    rejectExtra(obj, path);
    return new Node(kind, a, content, marks, undefined);
  }

  budget(path: string, depth: number): void {
    this.nodes++;
    if (depth > MAX_DEPTH) throw new SchemaError(Code.TooDeep, path, `nesting deeper than ${MAX_DEPTH}`);
    if (this.nodes > MAX_NODES) throw new SchemaError(Code.TooLarge, path, `more than ${MAX_NODES} nodes`);
  }

  textNode(obj: Fields, path: string): Node {
    const text = takeStr(obj, "text");
    if (text === undefined || text === "") {
      throw new SchemaError(Code.BadText, path, "text nodes need non-empty `text`");
    }
    if (text.includes("\0")) throw nul(path, "`text`");
    this.text += utf8Len(text);
    if (this.text > MAX_TEXT) throw new SchemaError(Code.TooLarge, path, "more than 16 MiB of text");
    const marks = this.marks(take(obj, "marks"), path);
    rejectExtra(obj, path);
    return Node.text(text, marks);
  }

  static attrs(owner: string, specs: readonly AttrSpec[], given: Json | undefined, path: string): JsonObject {
    let g: Fields;
    if (given === undefined || given === null) g = new Map();
    else if (json.isObject(given)) g = fields(given);
    else throw new SchemaError(Code.BadAttr, path, "`attrs` must be an object");
    for (const [k, v] of g) {
      if (k.includes("\0") || hasNul(v)) throw nul(path, `an attr of \`${owner}\``);
    }
    const out: JsonObject = {};
    for (const spec of specs) {
      const v = attrValue(owner, spec, take(g, spec.name), path);
      json.set(out, spec.name, v);
    }
    const k = firstKey(g);
    if (k !== undefined) throw new SchemaError(Code.UnknownAttr, path, `\`${owner}\` has no attr \`${k}\``);
    const off = attrs.lengthOff(specs, out);
    if (off !== undefined) throw new SchemaError(Code.BadAttr, path, attrs.lengthReason(owner, off));
    return out;
  }

  marks(given: Json | undefined, path: string): Mark[] {
    if (given === undefined || given === null) return [];
    if (!Array.isArray(given)) throw new SchemaError(Code.BadMarks, path, "`marks` must be an array");
    const out: Mark[] = [];
    for (const m of given) {
      const mark = this.mark(m, path);
      if (mark !== undefined) out.push(mark);
    }
    try {
      sortMarks(this.s, out);
    } catch (e) {
      throw new SchemaError(Code.BadMarks, path, e instanceof Error ? e.message : String(e));
    }
    return out;
  }

  /** One mark; `undefined` when it was a link whose URL was unsafe (the link is dropped, the text kept). */
  mark(value: Json, path: string): Mark | undefined {
    if (!json.isObject(value)) throw new SchemaError(Code.BadMarks, path, "a mark must be an object");
    const obj = fields(value);
    const kind = takeStr(obj, "type");
    if (kind === undefined) throw new SchemaError(Code.BadMarks, path, "mark without `type`");
    if (kind.includes("\0")) throw nul(path, "a mark's `type`");
    const found = this.s.mark(kind);
    if (found === undefined) throw new SchemaError(Code.UnknownMark, path, `unknown mark \`${kind}\``);
    const a = Validator.attrs(kind, found[1].attrs, take(obj, "attrs"), path);
    rejectExtra(obj, path);
    const href = json.get(a, "href");
    const unsafeLink = kind === "link" && (href === undefined || href === null);
    return unsafeLink ? undefined : new Mark(kind, a);
  }

  children(kind: string, given: Json | undefined, path: string, depth: number): Node[] {
    let list: Json[];
    if (given === undefined || given === null) list = [];
    else if (Array.isArray(given)) list = given;
    else throw new SchemaError(Code.BadContent, path, "`content` must be an array");
    const raw: Node[] = [];
    list.forEach((c, i) => {
      raw.push(this.node(c, `${path}/content/${i}`, depth + 1));
    });
    const out = mergeText(raw);
    this.checkContent(kind, out, path);
    return out;
  }

  checkContent(kind: string, children: readonly Node[], path: string): void {
    const found = this.s.node(kind);
    if (found === undefined) return;
    const spec = found[1];
    const expr = spec.content;
    if (expr === undefined) {
      if (children.length === 0) return;
      throw new SchemaError(Code.BadContent, path, `\`${kind}\` is a leaf`);
    }
    const types: number[] = [];
    for (const c of children) {
      const n = this.s.node(c.type);
      if (n !== undefined) types.push(n[0]);
    }
    if (!expr.matches(types)) {
      const names = children.map((c) => c.type);
      throw new SchemaError(Code.BadContent, path, `\`${kind}\` cannot contain [${names.join(", ")}]`);
    }
    this.checkChildMarks(kind, spec.marks, children, path);
  }

  checkChildMarks(kind: string, allowed: readonly number[] | undefined, children: readonly Node[], path: string): void {
    if (allowed === undefined) return;
    for (const c of children) {
      for (const m of c.marks) {
        const found = this.s.mark(m.type);
        if (found === undefined || !allowed.includes(found[0])) {
          throw new SchemaError(Code.BadMarks, path, `\`${kind}\` does not allow mark \`${m.type}\``);
        }
      }
    }
  }
}

function attrValue(owner: string, spec: AttrSpec, given: Json | undefined, path: string): Json {
  if (given === undefined) return json.clone(spec.default);
  const c = attrs.checkGiven(spec, given);
  switch (c.kind) {
    case "Ok":
    case "Sanitized":
      return json.clone(c.value);
    case "Bad":
      throw new SchemaError(Code.BadAttr, path, `\`${owner}\`: ${c.why}`);
  }
}

function takeStr(obj: Fields, key: string): string | undefined {
  const v = take(obj, key);
  return typeof v === "string" ? v : undefined;
}

function rejectExtra(obj: Fields, path: string): void {
  const k = firstKey(obj);
  if (k === undefined) return;
  if (k.includes("\0")) throw nul(path, "a field name");
  throw new SchemaError(Code.NotANode, path, `unexpected field \`${k}\``);
}

function nul(path: string, what: string): SchemaError {
  const msg = `${what} holds U+0000 (NUL), which cannot be stored: remove it`;
  return new SchemaError(Code.InvalidCharacter, path, msg);
}

/** `value` when it nests at most `MAX_JSON_DEPTH` levels; else refused before any walk, and dropped flat. */
function shallow(value: Json, path: string): Json {
  if (nestsWithin(value, MAX_JSON_DEPTH)) return value;
  dropFlat(value);
  throw new SchemaError(Code.TooDeep, path, `nesting deeper than ${MAX_DEPTH}`);
}

/**
 * Required attrs must be set after sanitizing, either always or when a named attr is unset.
 * An unsafe or foreign URL is refused here.
 */
function checkTree(s: Schema, node: Node, path: string): void {
  const a = s.node(node.type)?.[1].missingRequired(node.attrs);
  if (a !== undefined) {
    const why = node.type === "embed" ? " (embeds need an https URL on an allow-listed provider)" : "";
    const msg = `\`${node.type}\` needs a valid ${a.needed()}${why}`;
    throw new SchemaError(Code.MissingAttr, path, msg);
  }
  node.content.forEach((c, i) => {
    checkTree(s, c, `${path}/content/${i}`);
  });
}
