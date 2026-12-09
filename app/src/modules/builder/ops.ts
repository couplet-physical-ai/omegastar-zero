// Building an overlay's ops from editor actions: each action appends one op, folded into the previous op when it
// only refines it (two renames of one node, a rename of a node this overlay just added, hide then show).
import { navAddress, parseAddress, sectionAddress, segment, spaceAddress } from "../../platform/layout";
import type { LayoutNode, LayoutOp, SetValues } from "../../platform/types";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function mergeValues(a: SetValues, b: SetValues): SetValues {
  const out: SetValues = { ...a, ...b };
  if (a.props && b.props) out.props = mergeProps(a.props, b.props);
  return out;
}

function mergeProps(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? mergeProps(out[k] as Record<string, unknown>, v) : v;
  return out;
}

/** The address an `add` op creates. */
export function addedAddress(op: Extract<LayoutOp, { op: "add" }>): string {
  const node = segment(op.parent === "page" ? "page" : op.parent === "space" ? "space" : "nav", op.node.id);
  if (op.parent === "page" || op.parent === "space") return node;
  const parent = parseAddress(op.parent);
  const kind = parent?.root === "page" ? (op.node.kind ?? "section") : "nav";
  return `${op.parent}/${segment(kind, op.node.id)}`;
}

function applyToNode(node: LayoutNode, values: SetValues): LayoutNode {
  const out: LayoutNode = { ...node };
  for (const key of ["title", "label", "icon", "description"] as const) {
    const v = values[key];
    if (v !== undefined) out[key] = v;
  }
  if (values.params !== undefined) out.params = values.params;
  if (values.props !== undefined) {
    const merged = mergeProps(node.props ?? {}, values.props);
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
    out.props = merged;
  }
  return out;
}

/** `ops` plus `op`, folded into the last op when it only refines it. */
export function appendOp(ops: readonly LayoutOp[], op: LayoutOp): LayoutOp[] {
  const last = ops[ops.length - 1];
  const rest = ops.slice(0, -1);
  if (last && op.op === "set") {
    if (last.op === "set" && last.target === op.target) return [...rest, { ...last, values: mergeValues(last.values, op.values) }];
    if (last.op === "add" && addedAddress(last) === op.target) return [...rest, { ...last, node: applyToNode(last.node, op.values) }];
  }
  if (last && (op.op === "hide" || op.op === "show") && (last.op === "hide" || last.op === "show") && last.target === op.target) {
    return [...rest, op];
  }
  if (last && op.op === "remove" && last.op === "add" && addedAddress(last) === op.target) return rest;
  return [...ops, op];
}

/** A short line describing an op for the changes list. */
export function describeOp(op: LayoutOp): string {
  switch (op.op) {
    case "hide":
      return `Hide ${op.target}`;
    case "show":
      return `Show ${op.target}`;
    case "set": {
      const name = op.values.title ?? op.values.label;
      return name !== undefined ? `Rename ${op.target} to "${name}"` : `Change ${op.target}`;
    }
    case "move":
      return `Move ${op.target}${op.parent ? ` into ${op.parent}` : ""}${op.before ? ` before ${op.before}` : op.after ? ` after ${op.after}` : op.index !== undefined ? ` to position ${op.index + 1}` : " to the end"}`;
    case "add":
      return `Add ${op.node.title ?? op.node.label ?? op.node.id} to ${op.parent}`;
    case "remove":
      return `Remove ${op.target}`;
    default:
      return "Unknown change";
  }
}

export { navAddress, sectionAddress, spaceAddress };
