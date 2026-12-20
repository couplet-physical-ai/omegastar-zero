// @vitest-environment jsdom
// Local typing on an open page: the real editor on docs.page, with its room on the fake server.
// The room stores and confirms each update a microtask later, before the next key.
// Per keystroke the test counts renders of the page frame (LoadedPage), of the editor and of every component.
// It counts localStorage writes too. Once the page is dirty, a keystroke renders neither the frame nor the editor.
import "../../editor/testing/setup";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { pmSchema } from "../../schema/pm";
import { FakeDocsServer } from "../../data/fake";
import { releaseAllLiveDocs } from "../../data/liveDoc";
import { setDocsTransport } from "../../data/store";
import { setDocsOwner } from "../../host/docsHost";
import { viewProps } from "../home/viewTesting";
import { installCommentRoutes } from "./comments/fakeComments";
import { installPageRoutes } from "./rail/fakePage";
import { resetRailState } from "./rail";
import { installShareRoutes } from "../../shell/share/fakeShare";
import DocsPage from "./DocsPage";

type Fiber = { tag: number; flags: number; type: unknown; child: Fiber | null; sibling: Fiber | null };

// React reads the DevTools hook when react-dom loads, so the stub goes in before any import runs.
const probe = vi.hoisted(() => {
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15]);
  const p = { renders: new Map<string, number>(), total: 0, prev: new Set<object>() };
  // A fiber object also in the previous commit was not reached this time: its PerformedWork flag is stale.
  const walk = (root: { current: Fiber }) => {
    const next = new Set<object>();
    const stack: Fiber[] = [root.current];
    while (stack.length) {
      const f = stack.pop()!;
      next.add(f);
      if (!p.prev.has(f) && f.flags & 1 && COMPONENT_TAGS.has(f.tag)) {
        const t = f.type as { name?: string; displayName?: string; render?: { name?: string }; type?: { name?: string } } | null;
        const name = t?.displayName ?? t?.name ?? t?.render?.name ?? t?.type?.name ?? "?";
        p.renders.set(name, (p.renders.get(name) ?? 0) + 1);
        p.total++;
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    p.prev = next;
  };
  // oxlint-disable-next-line eslint/no-underscore-dangle -- a library field with no public accessor
  (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject: () => 1,
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root),
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
  };
  return p;
});

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };
let seq = 0;
const bid = () => `k${(++seq).toString(36).padStart(9, "0")}`;
const P = (s: string): J => ({ type: "paragraph", attrs: { blockId: bid() }, content: [{ type: "text", text: s }] });
const H = (s: string): J => ({ type: "heading", attrs: { blockId: bid(), level: 2 }, content: [{ type: "text", text: s }] });
const UL = (...xs: string[]): J => ({ type: "bulletList", attrs: { blockId: bid() }, content: xs.map((s) => ({ type: "listItem", attrs: { blockId: bid() }, content: [P(s)] })) });
/** 30 sections of five blocks: 151 top-level blocks. */
const handbook = (): J => ({
  type: "doc",
  content: [
    P("Everything about working here, in one long page."),
    ...Array.from({ length: 30 }, (_, i) => [
      H(`${i + 1}. Policy, part ${i + 1}`),
      P(`Section ${i + 1} explains what applies, who approves it and where the forms live.`),
      P("If anything here conflicts with your offer letter, the offer letter wins."),
      UL("Who it applies to", "How to request it", "Who approves it"),
      P(`Last reviewed in week ${(i % 52) + 1}.`),
    ]).flat(),
  ],
});

const KEYSTROKES = 30;
const TEXT = "Typing locally, one character at a time. ";
/** The components a keystroke must leave alone: the page frame and the editor. */
const WATCHED = ["LoadedPage", "DocBody", "DocEditor", "DocEditorImpl", "PageHeader", "PageRail"] as const;

let s: FakeDocsServer;
let pageId: string;

beforeEach(() => {
  resetRailState();
  localStorage.clear();
  s = new FakeDocsServer();
  installPageRoutes(s);
  installCommentRoutes(s);
  installShareRoutes(s);
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Handbook").id;
  const page = s.pages.get(pageId)!;
  const content = handbook();
  page.content = content as never;
  prosemirrorJSONToYXmlFragment(pmSchema(), content, page.doc.getXmlFragment("default"));
  setDocsOwner(() => s.me.id);
  setDocsTransport(s);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  releaseAllLiveDocs();
  setDocsOwner(() => null);
  setDocsTransport(null);
});

/** Lets queued work run: microtasks (the room's store and its acknowledgement), then one animation frame. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
  await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
}

const wait = () => act(() => new Promise<void>((r) => setTimeout(r, 5)));
const find = () => document.querySelector<HTMLElement & { editor?: Editor }>(".os-doc-live:not(.os-doc-pending) .ProseMirror[contenteditable='true']");

/** Waits until the live editor took over from the static copy and its lazy overlays are in.
 *  The fixed toolbar is then drawn in the page's slot. No time bound: the runner's own one holds. */
async function liveEditor(): Promise<Editor> {
  while (!find()?.editor) await wait();
  while (!document.querySelector(".dx-toolbar-slot [role='toolbar']")) await wait();
  await act(() => vi.dynamicImportSettled());
  await settle();
  return find()!.editor!;
}

/** The end of the nth top-level paragraph's text. */
function endOfParagraph(ed: Editor, nth: number): number {
  let seen = 0;
  let at = -1;
  ed.state.doc.forEach((node, offset) => {
    if (at < 0 && node.type.name === "paragraph" && ++seen === nth) at = offset + node.nodeSize - 1;
  });
  return at;
}

type Counts = Record<(typeof WATCHED)[number] | "all" | "storageWrites", number[]> & { names: Set<string> };

/** Types KEYSTROKES characters as a person does (focused, caret moving) and counts per keystroke. */
async function typeAndCount(ed: Editor, writes: { n: number }): Promise<Counts> {
  const out = Object.fromEntries([...WATCHED, "all", "storageWrites"].map((k) => [k, [] as number[]])) as unknown as Counts;
  out.names = new Set();
  for (let i = 0; i < KEYSTROKES; i++) {
    probe.renders.clear();
    probe.total = 0;
    writes.n = 0;
    act(() => void ed.view.dispatch(ed.state.tr.insertText(TEXT[i % TEXT.length]!)));
    await settle();
    for (const name of WATCHED) out[name].push(probe.renders.get(name) ?? 0);
    out.all.push(probe.total);
    for (const [name, n] of probe.renders) out.names.add(`${name}${n > 2 ? ` x${n}` : ""}`);
    out.storageWrites.push(writes.n);
  }
  return out;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("docs.page: local typing in the editor", () => {
  it("a keystroke renders neither the page frame nor the editor, and writes nothing to localStorage", async () => {
    render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    const ed = await liveEditor();
    await settle();
    // Focused, as a person typing is: the editor reports its selection on every caret move.
    ed.view.hasFocus = () => true;
    act(() => void ed.view.dom.dispatchEvent(new FocusEvent("focus")));
    act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, endOfParagraph(ed, 10)))));
    await settle();
    const writes = { n: 0 };
    const count = () => void (writes.n += 1);
    const set = Storage.prototype.setItem;
    const remove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      count();
      return set.call(this, k, v);
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, k: string) {
      count();
      return remove.call(this, k);
    });
    // The records' write-behind timer runs only when the test says so: a slow box can't move a write into the loop.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The first keystroke turns the page dirty.
    act(() => void ed.view.dispatch(ed.state.tr.insertText("T")));
    await settle();
    const m = await typeAndCount(ed, writes);
    const stats = [...WATCHED, "all", "storageWrites"].map((k) => `${k} total=${sum(m[k as keyof Counts] as number[])} max=${Math.max(...(m[k as keyof Counts] as number[]))}`);
    // Straight to stderr: Vitest hides console output of passing tests.
    process.stderr.write(`[editor-keystroke] n=${KEYSTROKES} ${stats.join(" | ")}\n`);
    expect(ed.state.doc.textBetween(0, ed.state.doc.content.size, "\n")).toContain(`week 3.T${TEXT.slice(0, KEYSTROKES)}`);
    expect(m.LoadedPage).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.DocBody).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.DocEditor).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.DocEditorImpl).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.PageHeader).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.PageRail).toEqual(Array(KEYSTROKES).fill(0));
    expect(m.storageWrites).toEqual(Array(KEYSTROKES).fill(0));
    // What does render: the Saved word and the room line, once for Saving and once for Saved.
    // The editor's block bar overlay renders too: it follows every editor transaction, and draws nothing here.
    expect([...m.names].toSorted()).toEqual(["LiveWord", "RichOverlay", "RoomLine", "SavingWord"]);
    // The room confirmed every keystroke: the page says Saved.
    expect(document.querySelector(".dx-meta")?.textContent).toContain("Saved");
  });
});
