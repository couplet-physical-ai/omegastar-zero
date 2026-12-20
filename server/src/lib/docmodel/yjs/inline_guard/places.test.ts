// Paths of elements as `Damage` counts them: Yjs child indices from the page fragment down, text runs included.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { Places } from "./places.ts";

describe("Places", () => {
  test("paths count text runs and go from the page fragment down", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    const t0 = new Y.XmlText("loose");
    const p = new Y.XmlElement("paragraph");
    const q = new Y.XmlElement("blockquote");
    frag.push([t0, p, q]);
    const a = new Y.XmlElement("mention");
    const b = new Y.XmlElement("date");
    p.push([new Y.XmlText("x"), a, new Y.XmlText("y"), b]);
    const inner = new Y.XmlElement("paragraph");
    const deep = new Y.XmlElement("futureInline");
    q.push([inner]);
    inner.push([new Y.XmlText("z"), deep]);

    const places = new Places();
    expect(places.path(p)).toEqual([1]);
    expect(places.path(q)).toEqual([2]);
    expect(places.path(a)).toEqual([1, 1]);
    expect(places.path(b)).toEqual([1, 3]);
    expect(places.path(inner)).toEqual([2, 0]);
    expect(places.path(deep)).toEqual([2, 0, 1]);
    // Counted once per parent: a later change is not seen by the same `Places`.
    p.insert(0, [new Y.XmlElement("hardBreak")]);
    expect(places.path(b)).toEqual([1, 3]);
    expect(new Places().path(b)).toEqual([1, 4]);
  });

  test("an element no longer on the page stands at 0 under its parent", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    const p = new Y.XmlElement("paragraph");
    const gone = new Y.XmlElement("mention");
    frag.push([new Y.XmlElement("heading"), p]);
    p.push([new Y.XmlText("a"), gone]);
    p.delete(1, 1);
    expect(new Places().path(gone)).toEqual([1, 0]);
  });
});
