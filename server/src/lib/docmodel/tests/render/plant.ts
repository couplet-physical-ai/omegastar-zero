// Lenient Yjs pages for tests: any ProseMirror JSON tree, known node types or not, written the y-prosemirror way.
import * as Y from "yjs";
import * as json from "../../json.ts";
import { JsonFloat } from "../../json.ts";
import type { Json } from "../../json.ts";
import { FRAGMENT } from "../../index.ts";

/** A Yjs page holding `doc` (a `{"type": "doc", "content": [...]}` tree) exactly as written. */
export function page(doc: Json): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    plant(frag, content(doc));
  });
  return [y, frag];
}

function content(n: Json | undefined): Json[] {
  return json.isObject(n) ? (json.asArray(json.get(n, "content")) ?? []) : [];
}

function field(n: Json | undefined, key: string): Json | undefined {
  return json.isObject(n) ? json.get(n, key) : undefined;
}

type Insert = { insert: string; attributes?: Record<string, unknown> };

/**
 * Elements named by type with their non-null attrs; each run of text nodes one `XmlText` whose formatting
 * attributes are the marks (`{bold: {}}`). Runs inside the caller's transaction.
 */
export function plant(parent: Y.XmlFragment | Y.XmlElement, nodes: readonly Json[]): void {
  let run: Insert[] = [];
  for (const n of nodes) {
    if (field(n, "type") === "text") {
      run.push(text(n));
      continue;
    }
    flush(parent, run);
    run = [];
    const el = new Y.XmlElement(json.asStr(field(n, "type")) ?? "");
    parent.push([el]);
    const attrs = json.asObject(field(n, "attrs"));
    for (const [k, v] of attrs === undefined ? [] : json.entries(attrs)) {
      if (v === null) continue;
      el.setAttribute(k, any(v) as never);
    }
    plant(el, content(n));
  }
  flush(parent, run);
}

/** `Any::from_json`: the value as Yjs stores it (a whole-valued float is its number). */
function any(v: Json): unknown {
  if (v instanceof JsonFloat) return v.value;
  if (Array.isArray(v)) return v.map(any);
  if (json.isObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of json.entries(v)) {
      Object.defineProperty(out, k, { value: any(x), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return v;
}

function text(n: Json): Insert {
  const marks = json.asArray(field(n, "marks")) ?? [];
  const attrs: Record<string, unknown> = {};
  let some = false;
  for (const m of marks) {
    const name = json.asStr(field(m, "type")) ?? "";
    const value = field(m, "attrs");
    Object.defineProperty(attrs, name, {
      value: any(value === undefined ? {} : value),
      writable: true,
      enumerable: true,
      configurable: true,
    });
    some = true;
  }
  const insert = json.asStr(field(n, "text")) ?? "";
  return some ? { insert, attributes: attrs } : { insert };
}

function flush(parent: Y.XmlFragment | Y.XmlElement, run: Insert[]): void {
  if (run.length > 0) {
    const xt = new Y.XmlText();
    parent.push([xt]);
    xt.applyDelta(run);
  }
}
