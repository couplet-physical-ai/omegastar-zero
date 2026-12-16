// @vitest-environment jsdom
// The typist's selection stays in its block through a peer's change: a Move or Turn into (y-sync re-creates the
// block), and peer typing before the caret (y-tiptap 3.3.0 kept the old offset, so the caret drifted).
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { readFileSync } from "node:fs";
import { caretKeepKey, shiftOffset } from "./caretKeep";
import { pmSchema } from "../../schema/pm";
import { yFragmentToJSON } from "../../schema/yjson";
import type { DocServices } from "../types";

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const para = (blockId: string, text: string) => ({ type: "paragraph", attrs: { blockId }, content: [{ type: "text", text }] });
const start = { type: "doc", content: [para("p0aaaaaaaa", "top line"), para("p1aaaaaaaa", "first block"), para("p2aaaaaaaa", "second block")] };

const mk = (ydoc: Y.Doc) =>
  render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={{ openLink: () => {} } as unknown as DocServices} toolbarEl={null} onMounted={() => {}} />);
const editorOf = (r: ReturnType<typeof render>) => (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;

async function pair() {
  const a = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start, a.getXmlFragment("default"));
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const ra = mk(a);
  const rb = mk(b);
  await flush();
  const [A, B] = [editorOf(ra), editorOf(rb)];
  const restores = { n: 0 };
  B.on("transaction", ({ appendedTransactions }: { appendedTransactions: Transaction[] }) => void (restores.n += appendedTransactions.filter((t) => t.getMeta(caretKeepKey)).length));
  const sync = () => {
    const ua = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
    const ub = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
    act(() => {
      Y.applyUpdate(b, ua);
      Y.applyUpdate(a, ub);
    });
  };
  const unmount = () => {
    ra.unmount();
    rb.unmount();
  };
  return { A, B, a, sync, restores, unmount };
}

/** Types `text` the way ProseMirror does for DOM input: handleTextInput props, else the default insert. */
function key(ed: Editor, text: string) {
  const v = ed.view;
  const { from, to } = v.state.selection;
  const deflt = () => v.state.tr.insertText(text, from, to);
  act(() => void (v.someProp("handleTextInput", (f) => f(v, from, to, text, deflt)) || v.dispatch(deflt())));
}

/** A server-side write of the whole page: same blockIds and text, every Y item new. */
function rewrite(y: Y.Doc) {
  const frag = y.getXmlFragment("default");
  const json = yFragmentToJSON(frag);
  y.transact(() => {
    frag.delete(0, frag.length);
    prosemirrorJSONToYXmlFragment(pmSchema(), json, frag);
  });
}

const blockText = (ed: Editor, blockId: string) => {
  let s = "";
  ed.state.doc.descendants((n) => {
    if (n.isTextblock && n.attrs.blockId === blockId) s = n.textContent;
    return !s;
  });
  return s;
};

/** Position of `offset` in the textblock with this blockId. */
function at(ed: Editor, blockId: string, offset: number): number {
  let pos = -1;
  ed.state.doc.descendants((n, p) => {
    if (n.isTextblock && n.attrs.blockId === blockId) pos = p + 1 + offset;
    return pos < 0;
  });
  return pos;
}
const select = (ed: Editor, from: number, to = from) => act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, from, to))));
const type = (ed: Editor, text: string, blockId: string, offset: number) => act(() => void ed.view.dispatch(ed.state.tr.insertText(text, at(ed, blockId, offset))));
const where = (ed: Editor) => {
  const { $anchor, $head } = ed.state.selection;
  const range = $anchor.pos === $head.pos ? "" : `${$anchor.parentOffset}-`;
  return `${$head.parent.type.name} ${$head.parent.attrs.blockId}@${range}${$head.parentOffset}`;
};

describe("caretKeep", () => {
  it("peer typing before the caret shifts it; after it, exactly at it or elsewhere leaves it; ranges too", async () => {
    const { A, B, sync, restores, unmount } = await pair();
    act(() => B.view.focus());
    select(B, at(B, "p2aaaaaaaa", 6));
    type(A, "XY", "p2aaaaaaaa", 0);
    sync();
    expect(where(B)).toBe("paragraph p2aaaaaaaa@8");
    const fixes = restores.n;
    type(A, "!", "p2aaaaaaaa", 10);
    sync();
    // A peer's text typed exactly at the caret goes after it: the caret keeps to the character before it.
    type(A, "ab", "p2aaaaaaaa", 8);
    sync();
    type(A, "?", "p0aaaaaaaa", 3);
    sync();
    expect([where(B), B.state.selection.$head.parent.textContent, restores.n]).toEqual(["paragraph p2aaaaaaaa@8", "XYsecondab b!lock", fixes]);
    select(B, at(B, "p2aaaaaaaa", 2), at(B, "p2aaaaaaaa", 6));
    type(A, "Z", "p2aaaaaaaa", 0);
    sync();
    expect(where(B)).toBe("paragraph p2aaaaaaaa@3-7");
    unmount();
  });

  it("keeps the caret in its block through a peer's Turn into and Move", async () => {
    const { A, B, sync, unmount } = await pair();
    act(() => B.view.focus());
    select(B, at(B, "p2aaaaaaaa", 6));
    select(A, at(A, "p2aaaaaaaa", 1));
    act(() => void A.commands.osTurnInto("heading", { level: 2 }));
    sync();
    await flush();
    expect(where(B)).toBe("heading p2aaaaaaaa@6");
    act(() => void A.commands.osMoveBlock("up"));
    sync();
    await flush();
    expect([B.state.doc.child(1).attrs.blockId, where(B)]).toEqual(["p2aaaaaaaa", "heading p2aaaaaaaa@6"]);
    unmount();
  });

  it("concurrent typing: the caret stays in its block, and a later re-insert of the typing puts it after it", async () => {
    const { A, B, sync, unmount } = await pair();
    act(() => B.view.focus());
    select(B, at(B, "p1aaaaaaaa", 11));
    act(() => void B.view.dispatch(B.state.tr.insertText(" plus B")));
    select(A, at(A, "p1aaaaaaaa", 1));
    act(() => void A.commands.osTurnInto("heading", { level: 2 }));
    sync();
    await flush();
    const block = () => B.state.selection.$head.parent;
    expect([block().attrs.blockId, B.state.selection.$head.parentOffset]).toEqual(["p1aaaaaaaa", Math.min(18, block().content.size)]);
    if (!block().textContent.includes(" plus B")) type(B, " plus B", "p1aaaaaaaa", 11);
    expect([block().textContent, where(B)]).toEqual(["first block plus B", "heading p1aaaaaaaa@18"]);
    unmount();
  });

  it("does nothing while unfocused or for a node selection", async () => {
    const { A, B, sync, restores, unmount } = await pair();
    select(B, at(B, "p2aaaaaaaa", 6));
    select(A, at(A, "p2aaaaaaaa", 1));
    act(() => void A.commands.osTurnInto("heading", { level: 2 }));
    sync();
    await flush();
    act(() => B.view.focus());
    act(() => void B.view.dispatch(B.state.tr.setSelection(NodeSelection.create(B.state.doc, 0))));
    type(A, "XY", "p0aaaaaaaa", 0);
    sync();
    expect([restores.n, B.state.selection instanceof NodeSelection]).toEqual([0, true]);
    unmount();
  });

  it("the y-tiptap version is the one caretKeep works around", () => {
    const pkg = JSON.parse(readFileSync(`${process.cwd()}/node_modules/@tiptap/y-tiptap/package.json`, "utf8")) as { version: string };
    expect(pkg.version, "caretKeep works around y-tiptap 3.3.0 restoreRelativeSelection: re-check it before upgrading").toBe("3.3.0");
  });

  // y-sync re-creates the block's Y element for these, so its own relative positions die and upstream's structural
  // recovery has to place the caret; the next typed character must land at the same logical offset.
  it("a peer's Move down, Move up, Turn into and whole-page rewrite: the caret follows its block, typing lands right", async () => {
    const ops: [string, (A: Editor, a: Y.Doc) => void, string][] = [
      ["down", (A) => void A.commands.osMoveBlock("down"), "paragraph"],
      ["up", (A) => void A.commands.osMoveBlock("up"), "paragraph"],
      ["heading", (A) => void A.commands.osTurnInto("heading", { level: 2 }), "heading"],
      ["rewrite", (_A, a) => rewrite(a), "paragraph"],
    ];
    const seen: string[] = [];
    for (const [name, op, kind] of ops) {
      const { A, B, a, sync, unmount } = await pair();
      act(() => B.view.focus());
      select(B, at(B, "p1aaaaaaaa", 5));
      select(A, at(A, "p1aaaaaaaa", 2));
      act(() => op(A, a));
      sync();
      await flush();
      key(B, "★");
      seen.push(`${name}: ${where(B)} ${blockText(B, "p1aaaaaaaa")}`);
      expect(where(B).startsWith(kind)).toBe(true);
      unmount();
    }
    expect(seen.map((s) => s.replace(/^\w+: \w+ /, ""))).toEqual(Array(4).fill("p1aaaaaaaa@6 first★ block"));
  });

  it("10 seeded rounds: after each peer change the next key lands at the caret's logical place", async () => {
    const { A, B, sync, unmount } = await pair();
    act(() => B.view.focus());
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
    const peer: [string, (o: number) => [string, number, number, string]][] = [
      ["insert before", (o) => ["p2aaaaaaaa", rnd(o + 1), 0, "ab"]],
      ["delete before", (o) => ["p2aaaaaaaa", Math.max(0, o - 2), Math.min(2, o), ""]],
      ["insert at caret", (o) => ["p2aaaaaaaa", o, 0, "xy"]],
      ["earlier block", () => ["p1aaaaaaaa", 0, 1, "Q"]],
      ["after caret", (o) => ["p2aaaaaaaa", o + 1, 0, "zz"]],
    ];
    for (let round = 0; round < 10; round += 1) {
      const text = blockText(B, "p2aaaaaaaa");
      const o = 1 + rnd(text.length - 2);
      select(B, at(B, "p2aaaaaaaa", o));
      const [name, plan] = peer[round % peer.length]!;
      const [blockId, from, len, ins] = plan(o);
      act(() => void A.view.dispatch(A.state.tr.insertText(ins, at(A, blockId, from), at(A, blockId, from + len))));
      sync();
      key(B, "★");
      const shift = blockId !== "p2aaaaaaaa" || from >= o ? 0 : ins.length - len;
      const after = blockId === "p2aaaaaaaa" ? text.slice(0, from) + ins + text.slice(from + len) : text;
      const want = `${after.slice(0, o + shift)}★${after.slice(o + shift)}`;
      expect(`${round} ${name}: ${blockText(B, "p2aaaaaaaa")}`).toBe(`${round} ${name}: ${want}`);
      act(() => void B.view.dispatch(B.state.tr.delete(B.state.selection.from - 1, B.state.selection.from)));
      sync();
    }
    const text = blockText(B, "p2aaaaaaaa");
    select(B, at(B, "p2aaaaaaaa", 2), at(B, "p2aaaaaaaa", 6));
    const picked = text.slice(2, 6);
    act(() => void A.view.dispatch(A.state.tr.insertText("RANGE", at(A, "p2aaaaaaaa", 0))));
    sync();
    const { from, to } = B.state.selection;
    expect(B.state.doc.textBetween(from, to)).toBe(picked);
    unmount();
  });

  it("maps an offset through a text change: before it stays, after it shifts, inside it is null", () => {
    expect([shiftOffset("first block", "first big block", 3), shiftOffset("first block", "first big block", 8), shiftOffset("abcdef", "abXYef", 3)]).toEqual([3, 12, null]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
