// A plain ProseMirror Schema built from schema.json: validation, tests and the static renderer.
import { Schema, type AttributeSpec, type MarkSpec, type NodeSpec } from "@tiptap/pm/model";
import { schemaJson, type AttrSpec, type DocSchemaJson } from "./spec";
import { urlAllowed } from "./url";
import { attrError } from "./check";

// The checks live in check.ts (no ProseMirror) so DocStatic shares them; re-exported for existing importers.
export { attrError, markAttrs, nodeAttrs } from "./check";
export { urlAllowed };

function attrSpecs(attrs: AttrSpec[]): Record<string, AttributeSpec> {
  const out: Record<string, AttributeSpec> = {};
  for (const a of attrs) {
    out[a.name] = {
      default: a.default,
      validate: (v: unknown) => {
        const err = attrError(a, v);
        if (err) throw new RangeError(err);
      },
    };
  }
  return out;
}

function nodeSpecs(json: DocSchemaJson): Record<string, NodeSpec> {
  const out: Record<string, NodeSpec> = {};
  for (const n of json.nodes) {
    const spec: NodeSpec = { attrs: attrSpecs(n.attrs) };
    if (n.content !== undefined) spec.content = n.content;
    if (n.group !== undefined) spec.group = n.group;
    if (n.marks !== undefined) spec.marks = n.marks;
    if (n.inline) spec.inline = true;
    if (n.atom) spec.atom = true;
    if (n.code) spec.code = true;
    out[n.name] = spec;
  }
  return out;
}

function markSpecs(json: DocSchemaJson): Record<string, MarkSpec> {
  const out: Record<string, MarkSpec> = {};
  for (const m of json.marks) {
    const spec: MarkSpec = { attrs: attrSpecs(m.attrs) };
    if (m.inclusive !== undefined) spec.inclusive = m.inclusive;
    if (m.excludes !== undefined) spec.excludes = m.excludes;
    out[m.name] = spec;
  }
  return out;
}

export function buildPmSchema(json: DocSchemaJson = schemaJson): Schema {
  return new Schema({ topNode: json.topNode, nodes: nodeSpecs(json), marks: markSpecs(json) });
}

let cached: Schema | null = null;

/** The shared plain schema (no DOM specs): `Node.fromJSON(pmSchema(), json).check()` validates a doc. */
export function pmSchema(): Schema {
  return (cached ??= buildPmSchema());
}
