// Tiptap attribute definitions generated from schema.json, plus the generic data-* HTML round trip for clipboard.
import type { Attributes } from "@tiptap/core";
import { markSpec, nodeSpec, type AttrSpec } from "../../schema/spec";
import { markAttrs, nodeAttrs, repairAttr } from "../../schema/check";

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
export const dataName = (attr: string): string => (attr === "blockId" ? "data-block-id" : `data-${kebab(attr)}`);

function coerce(a: AttrSpec, raw: string | null): unknown {
  if (raw === null) return a.default;
  let v: unknown = raw;
  if (a.type === "integer" || a.type === "number") v = Number(raw);
  else if (a.type === "boolean") v = raw === "true" || raw === "";
  else if (a.type === "integerArray") v = raw.split(",").map((x) => Number.parseInt(x, 10));
  return repairAttr(a, v);
}

export function parseDataAttr(a: AttrSpec, el: HTMLElement): unknown {
  return coerce(a, el.getAttribute(dataName(a.name)));
}

type Overrides = Record<string, Partial<Attributes[string]>>;

function build(attrs: AttrSpec[], overrides: Overrides): Attributes {
  const out: Attributes = {};
  for (const a of attrs) {
    out[a.name] = {
      default: a.default,
      rendered: false,
      keepOnSplit: a.name !== "blockId",
      parseHTML: (el: HTMLElement) => parseDataAttr(a, el),
      ...overrides[a.name],
    };
  }
  return out;
}

/** addAttributes() for a node, straight from schema.json. */
export const nodeAttributes = (name: string, overrides: Overrides = {}): Attributes => build(nodeSpec(name)?.attrs ?? [], overrides);
export const markAttributes = (name: string, overrides: Overrides = {}): Attributes => build(markSpec(name)?.attrs ?? [], overrides);

/** data-* attributes for the clipboard/HTML form of a node (non-null attrs only, each valid or its default). */
export function dataAttrs(name: string, attrs: Record<string, unknown>, isMark = false): Record<string, string> {
  const spec = isMark ? markSpec(name) : nodeSpec(name);
  const clean = isMark ? markAttrs(name, attrs) : nodeAttrs(name, attrs);
  const out: Record<string, string> = {};
  for (const a of spec?.attrs ?? []) {
    const v = clean[a.name];
    if (v === null || v === undefined) continue;
    out[dataName(a.name)] = Array.isArray(v) ? v.join(",") : String(v);
  }
  return out;
}
