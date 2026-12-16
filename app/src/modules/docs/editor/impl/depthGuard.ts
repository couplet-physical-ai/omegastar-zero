// y-sync builds ProseMirror nodes recursively, so Yjs nested past MAX_Y_DEPTH (a dev server, an offline copy, a server
// bug: the server refuses past 64) would overflow the stack in a Yjs observer. Such a block is never built: the
// binding reports it as content that does not fit, and the schema lock shows the page statically.
import type * as Y from "yjs";
import { ProsemirrorBinding } from "@tiptap/y-tiptap";
import type { Fragment } from "@tiptap/pm/model";
import { MAX_Y_DEPTH } from "../../schema/yjson";

const isElement = (c: unknown): c is Y.XmlElement => typeof (c as Y.XmlElement)?.nodeName === "string" && typeof (c as Y.XmlElement).toArray === "function";

/** Whether an element under `top` (a top-level block, level 1) sits deeper than `limit`: an explicit stack. */
export function nestedPast(top: Y.XmlElement, limit = MAX_Y_DEPTH): boolean {
  const stack: [Y.XmlElement, number][] = [[top, 1]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [el, depth] = next;
    if (depth > limit) return true;
    for (const c of el.toArray()) if (isElement(c)) stack.push([c, depth + 1]);
  }
  return false;
}

type Binding = {
  type: Y.XmlFragment;
  mapping: Map<unknown, unknown>;
  projectionError: Error | null;
  view: { state: { doc: { content: Fragment } } };
  createDocumentContent(): Fragment;
};
export const TOO_DEEP_MESSAGE = "Shared content is nested too deeply to show";

/** Blocks y-sync is about to build (unchanged ones stay in its mapping): one walk per changed block. */
const tooDeep = (b: Binding) => b.type.toArray().some((t) => isElement(t) && !b.mapping.has(t) && nestedPast(t));

let installed = false;

/** Once: y-sync's content builder (initial render, peers' changes, snapshots) skips building too-deep content. */
export function guardDepthOnSync(): void {
  if (installed) return;
  installed = true;
  const proto = ProsemirrorBinding.prototype as unknown as Binding;
  const build = proto.createDocumentContent;
  proto.createDocumentContent = function (this: Binding) {
    if (!tooDeep(this)) return build.call(this);
    this.projectionError = new RangeError(TOO_DEEP_MESSAGE);
    return this.view.state.doc.content;
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
