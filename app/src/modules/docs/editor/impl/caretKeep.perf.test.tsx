// @vitest-environment jsdom
// caretKeep runs on every remote transaction: its own cost on a 5,000-block page, caret near the top and near the end
// (median over 200 remote transactions each). The peer is a bare Y.Doc, so only my editor's work is timed.
import "../testing/setup";
import { expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { caretKeepKey } from "./caretKeep";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

const BLOCKS = 5000;
const TXS = 200;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const id = (i: number) => `b${String(i).padStart(9, "0")}`;
const median = (xs: number[]) => [...xs].toSorted((a, b) => a - b)[xs.length >> 1];
type Append = (trs: readonly Transaction[], old: EditorState, state: EditorState) => Transaction | null | undefined;

it(`caretKeep's own cost per remote transaction on a ${BLOCKS}-block page does not grow with the caret's place`, async () => {
  const peer = new Y.Doc();
  const content = Array.from({ length: BLOCKS }, (_, i) => ({ type: "paragraph", attrs: { blockId: id(i) }, content: [{ type: "text", text: `block number ${i} with some text` }] }));
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content }, peer.getXmlFragment("default"));
  const mine = new Y.Doc();
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(peer));
  const r = render(<DocEditorImpl ydoc={mine} awareness={new Awareness(mine)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={{ openLink: () => {} } as unknown as DocServices} toolbarEl={null} onMounted={() => {}} />);
  await act(async () => new Promise((res) => setTimeout(res, 0)));
  const ed = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  act(() => ed.view.focus());
  ed.view.hasFocus = () => true;
  const spec = caretKeepKey.get(ed.state)!.spec as { appendTransaction: Append };
  const run = (block: number) => {
    const start = ed.state.doc.resolve(0).posAtIndex(block) + 1;
    act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, start + 10))));
    const [own, whole] = [[] as number[], [] as number[]];
    const orig = spec.appendTransaction;
    spec.appendTransaction = (...a) => {
      const t = performance.now();
      const out = orig(...a);
      own.push(performance.now() - t);
      return out;
    };
    const text = (peer.getXmlFragment("default").get(block) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; i < TXS; i += 1) {
      text.insert(0, "x");
      const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(mine));
      const t = performance.now();
      act(() => Y.applyUpdate(mine, update));
      whole.push(performance.now() - t);
    }
    spec.appendTransaction = orig;
    return { block, own: median(own), whole: median(whole), calls: own.length, offset: ed.state.selection.$head.parentOffset };
  };
  const [top, end] = [run(10), run(BLOCKS - 10)];
  console.info(`caretKeep per remote tx, ${BLOCKS} blocks, median of ${TXS}: ${[top, end].map((m) => `block ${m.block}: ${m.own!.toFixed(4)} ms own, ${m.whole!.toFixed(1)} ms whole tx`).join("; ")}`);
  // Each peer key lands before my caret, so it moves along: the work was done, on every transaction.
  expect([top.calls, end.calls, top.offset, end.offset]).toEqual([TXS, TXS, 10 + TXS, 10 + TXS]);
  expect(end.own).toBeLessThan(top.own! * 2.5 + 0.05);
  r.unmount();
}, 300_000);
