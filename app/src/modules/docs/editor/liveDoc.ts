// The page as ProseMirror JSON from a live Y.Doc, for DocStatic while the editor cannot take it (schema lock).
// Unchanged top-level blocks keep their JSON object, so DocStatic re-renders only what changed.
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import { yElementToJSON } from "../schema/yjson";
import type { DocJSON, NodeJSON } from "../schema/types";

const SETTLE_MS = 60;

/** The top-level child of `frag` that `target` sits in (null = the fragment's own list changed). */
function topOf(frag: Y.XmlFragment, target: Y.AbstractType<unknown>): unknown {
  let t: Y.AbstractType<unknown> | null = target;
  while (t && t.parent && t.parent !== frag) t = t.parent as Y.AbstractType<unknown>;
  return t && t !== frag ? t : null;
}

function build(frag: Y.XmlFragment, cache: WeakMap<object, NodeJSON>): DocJSON {
  const content: NodeJSON[] = [];
  for (const c of frag.toArray()) {
    if (typeof (c as Y.XmlElement).nodeName !== "string") continue;
    let json = cache.get(c);
    if (!json) cache.set(c, (json = yElementToJSON(c as Y.XmlElement)));
    content.push(json);
  }
  return { type: "doc", content } as DocJSON;
}

/** `onChange` gets the top-level blocks that changed since its last call (their JSON is rebuilt). */
export function useLiveDoc(frag: Y.XmlFragment, on: boolean, onChange: (changed: object[]) => void): DocJSON | null {
  const [doc, setDoc] = useState<DocJSON | null>(null);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (!on) return setDoc(null);
    const cache = new WeakMap<object, NodeJSON>();
    setDoc(build(frag, cache));
    let timer = 0;
    const dirty = new Set<object>();
    const settle = () => {
      setDoc(build(frag, cache));
      onChange([...dirty]);
      dirty.clear();
    };
    const observe = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const e of events) {
        const top = topOf(frag, e.target) as object | null;
        if (top) {
          cache.delete(top);
          dirty.add(top);
        }
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, SETTLE_MS);
    };
    frag.observeDeep(observe);
    return () => {
      window.clearTimeout(timer);
      frag.unobserveDeep(observe);
    };
  }, [frag, on, onChange]);
  return doc;
}
