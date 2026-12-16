// The y-sync boundary: y-tiptap builds nodes and marks from a peer's raw Y attrs (schema.node / schema.mark), and
// plugins and commands read node.attrs. Every type's attrs pass the schema sanitizer once, when created.
import type { Attrs, MarkType, NodeType, Schema } from "@tiptap/pm/model";
import { markAttrs, nodeAttrs } from "../../schema/check";
import { nodeSpec } from "../../schema/spec";

type Clean = (type: string, attrs: unknown) => Record<string, unknown>;
type Computing = NodeType & { computeAttrs(attrs: Attrs | null): Attrs };

const guarded = new WeakSet<Schema>();

/** `built` itself while every value is valid (mapping and equality see the same object), else a copy with each
 * invalid value replaced by its default; attrs outside schema.json are left alone. */
function fix(type: string, built: Attrs, clean: Clean): Attrs {
  const ok = clean(type, built);
  if (ok === built) return built;
  const bad = Object.keys(ok).filter((k) => ok[k] !== built[k]);
  if (!bad.length) return built;
  const out: Record<string, unknown> = Object.assign(Object.create(null), built);
  for (const k of bad) out[k] = ok[k];
  return out;
}

/** `attrs` with every stripOnWrite attr at its default (the same object when none is set). */
function strip(names: string[], attrs: Attrs): Attrs {
  const set = names.filter((n) => attrs[n] != null);
  if (!set.length) return attrs;
  const out: Record<string, unknown> = Object.assign(Object.create(null), attrs);
  for (const n of set) out[n] = null;
  return out;
}

function guardNode(type: Computing): void {
  const compute = type.computeAttrs.bind(type);
  const stripped = (nodeSpec(type.name)?.attrs ?? []).filter((a) => a.stripOnWrite).map((a) => a.name);
  type.computeAttrs = (attrs) => strip(stripped, fix(type.name, compute(attrs), nodeAttrs));
}

function guardMark(type: MarkType): void {
  const create = type.create.bind(type);
  type.create = (attrs) => {
    const mark = create(attrs);
    const ok = fix(type.name, mark.attrs, markAttrs);
    return ok === mark.attrs ? mark : create(ok);
  };
}

/** Once per editor schema, before any node exists (Tiptap's beforeCreate). */
export function guardAttrs(schema: Schema): void {
  if (guarded.has(schema)) return;
  guarded.add(schema);
  for (const t of Object.values(schema.nodes)) guardNode(t as Computing);
  for (const t of Object.values(schema.marks)) guardMark(t);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
