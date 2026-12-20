// Where elements stand in the page now: Yjs child indices from the page fragment down, as `Damage` paths count
// them (text runs count as children). Each parent's children are counted once, however many paths go through it.
import * as Y from "yjs";
import { xmlChildren } from "../values.ts";

export class Places {
  /** Per parent element (`null`: the page fragment), the index of each element child. */
  private at = new Map<Y.XmlElement | null, Map<Y.XmlElement, number>>();

  /** The path of `el` from the page fragment down. */
  path(el: Y.XmlElement): number[] {
    const path: number[] = [];
    let cur = el;
    for (;;) {
      const parent = cur.parent;
      path.push(this.index(parent, cur));
      if (parent instanceof Y.XmlElement) cur = parent;
      else break;
    }
    path.reverse();
    return path;
  }

  private index(parent: Y.AbstractType<unknown> | null, el: Y.XmlElement): number {
    let key: Y.XmlElement | null;
    if (parent instanceof Y.XmlElement) key = parent;
    else if (parent instanceof Y.XmlFragment) key = null;
    else return 0;
    let map = this.at.get(key);
    if (map === undefined) {
      map = indices(parent);
      this.at.set(key, map);
    }
    return map.get(el) ?? 0;
  }
}

/** Each element child of `parent` by its index among the children (text runs count). */
function indices(parent: Y.XmlFragment): Map<Y.XmlElement, number> {
  const out = new Map<Y.XmlElement, number>();
  xmlChildren(parent).forEach((c, i) => {
    if (c instanceof Y.XmlElement) out.set(c, i);
  });
  return out;
}
