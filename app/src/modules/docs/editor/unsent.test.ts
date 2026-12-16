// @vitest-environment jsdom
// unsentChanges: what a client has that the server does not, from the server's state vector (+ its delete set).
import "./testing/setup";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { pmSchema } from "../schema/pm";
import { unsentChanges } from "./unsent";

const p = (id: string, text: string) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] });
function pair() {
  const server = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [p("p1aaaaaaaa", "one"), p("p2aaaaaaaa", "two"), p("p3aaaaaaaa", "three")] }, server.getXmlFragment("default"));
  const local = new Y.Doc();
  Y.applyUpdate(local, Y.encodeStateAsUpdate(server));
  const state = () => ({ stateVector: Y.encodeStateVector(server), update: Y.encodeStateAsUpdate(server, Y.encodeStateVector(local)) });
  const frag = local.getXmlFragment("default");
  const text = (i: number) => (frag.get(i) as Y.XmlElement).get(0) as Y.XmlText;
  return { server, local, state, frag, text };
}

describe("unsentChanges", () => {
  it("nothing local: nothing unsent", () => {
    const { local, state } = pair();
    expect(unsentChanges(local, state())).toEqual({ unsent: false, blocks: 0, text: "" });
  });

  it("typing in two blocks: two blocks, their text as this client has it", () => {
    const { local, state, text } = pair();
    text(0).insert(3, " plus");
    text(2).insert(0, "and ");
    expect(unsentChanges(local, state())).toEqual({ unsent: true, blocks: 2, text: "one plus\n\nand three" });
  });

  it("a new block and a formatting change count; others' edits the server has do not", () => {
    const { server, local, state, frag, text } = pair();
    const el = new Y.XmlElement("paragraph");
    el.insert(0, [new Y.XmlText("new")]);
    frag.insert(3, [el]);
    text(1).format(0, 3, { bold: {} });
    ((server.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "server ");
    const r = unsentChanges(local, state());
    expect(r.blocks).toBe(2);
    expect(r.text).toBe("two\n\nnew");
  });

  it("deletions count only with the server's delete set; a removed block counts without text", () => {
    const { local, state, frag, text } = pair();
    text(0).delete(0, 1);
    frag.delete(2, 1);
    expect(unsentChanges(local, state().stateVector)).toEqual({ unsent: false, blocks: 0, text: "" });
    expect(unsentChanges(local, state())).toEqual({ unsent: true, blocks: 2, text: "ne" });
  });

  it("a block added and removed again before sending is no change", () => {
    const { local, state, frag } = pair();
    const el = new Y.XmlElement("paragraph");
    el.insert(0, [new Y.XmlText("tmp")]);
    frag.insert(1, [el]);
    frag.delete(1, 1);
    expect(unsentChanges(local, state()).unsent).toBe(false);
  });

  it("after the server takes everything, nothing is unsent", () => {
    const { server, local, state, text } = pair();
    text(0).insert(0, "x");
    Y.applyUpdate(server, Y.encodeStateAsUpdate(local, Y.encodeStateVector(server)));
    expect(unsentChanges(local, state()).unsent).toBe(false);
  });
});
