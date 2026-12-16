// @vitest-environment jsdom
// The real editor on docs.page with someone else in the room: their caret and name label show, and still do after the
// host remounts the editor on the same live doc and awareness (leave the page and come back within the grace), and
// with two views of one page when one closes.
import "../../editor/testing/setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { pmSchema } from "../../schema/pm";
import { FakeDocsServer } from "../../data/fake";
import { LiveProvider } from "../../data/live";
import { acquireLiveDoc, releaseAllLiveDocs } from "../../data/liveDoc";
import { setDocsTransport } from "../../data/store";
import { setDocsOwner } from "../../host/docsHost";
import { viewProps } from "../home/viewTesting";
import { installCommentRoutes } from "./comments/fakeComments";
import { installPageRoutes } from "./rail/fakePage";
import { resetRailState } from "./rail";
import { installShareRoutes } from "../../shell/share/fakeShare";
import DocsPage from "./DocsPage";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { DocStatic } from "../../editor/static";
import { LiveStatic } from "./LiveStatic";

const CONTENT = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "pump curve notes" }] }] };
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};

let s: FakeDocsServer;
let pageId: string;

beforeEach(() => {
  resetRailState();
  s = new FakeDocsServer();
  installPageRoutes(s);
  installCommentRoutes(s);
  installShareRoutes(s);
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  const page = s.pages.get(pageId)!;
  page.content = CONTENT;
  prosemirrorJSONToYXmlFragment(pmSchema(), CONTENT, page.doc.getXmlFragment("default"));
  setDocsOwner(() => s.me.id);
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  releaseAllLiveDocs();
  setDocsOwner(() => null);
  setDocsTransport(null);
});

/** Another device of the person (the room takes presence only under the socket's own person) with a caret. */
async function peerAt() {
  const peer = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
  peer.awareness.setLocalStateField("user", { id: s.me.id, name: "Ada (laptop)", email: s.me.email, color: "#1a237e" });
  peer.connect();
  await settle();
  const text = (peer.doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
  const move = async (i: number) => {
    const at = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, i));
    act(() => peer.awareness.setLocalStateField("cursor", { anchor: at, head: at }));
    await settle();
  };
  return { peer, move };
}

const caret = () => document.querySelector<HTMLElement>(".os-doc-host .os-caret");
const label = () => document.querySelector<HTMLElement>(".os-doc-host .os-caret-label");
const editable = () => document.querySelector<HTMLElement & { editor?: Editor }>('.os-doc-host [contenteditable="true"]');

describe("docs.page: others' carets and name labels across a host remount", () => {
  afterEach(() => void vi.useRealTimers());
  it("shows the peer's caret and label; after leaving the page and coming back on the same awareness, both still show", async () => {
    const view = render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    await waitFor(() => expect(editable()).toBeTruthy(), { timeout: 10_000 });
    const { peer, move } = await peerAt();
    await move(4);
    await waitFor(() => expect(caret()?.hasAttribute("data-active")).toBe(true));
    expect(label()?.textContent).toContain("Ada (laptop)");
    const before = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: s.me.id });
    const awareness = before.provider.awareness;
    before.release();

    // The host lets the page go and opens it again within the release grace: same live doc, a new editor.
    view.unmount();
    await settle();
    expect(document.querySelector(".os-caret")).toBeNull();
    render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    await waitFor(() => expect(editable()).toBeTruthy(), { timeout: 10_000 });
    const after = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: s.me.id });
    expect(after.provider.awareness).toBe(awareness);
    after.release();
    await waitFor(() => expect(caret()).toBeTruthy());
    await move(9);
    await waitFor(() => expect(caret()?.hasAttribute("data-active")).toBe(true));
    expect(label()?.textContent).toContain("Ada (laptop)");
    peer.destroy();
  });

  it("two views of the page (two tabs) on one awareness: closing one, the other still shows the peer's label", async () => {
    const one = render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    const two = render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    await waitFor(() => expect(document.querySelectorAll('.os-doc-host [contenteditable="true"]')).toHaveLength(2), { timeout: 10_000 });
    const { peer, move } = await peerAt();
    // A label goes idle on a 3 s timer (carets.ts): the clock runs as usual, then jumps past that instead of sleeping.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    await move(3);
    await waitFor(() => expect(two.container.querySelector(".os-caret")?.hasAttribute("data-active")).toBe(true));
    one.unmount();
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(3300));
    expect(two.container.querySelector(".os-caret")?.hasAttribute("data-active")).toBe(false);
    await move(8);
    await waitFor(() => expect(two.container.querySelector(".os-caret")?.hasAttribute("data-active")).toBe(true));
    expect(two.container.querySelector(".os-caret-label")?.textContent).toContain("Ada (laptop)");
    peer.destroy();
  });
});

describe("docs.page: a person whose editor lost focus is still seen", () => {
  // jsdom has no layout: a caret's box is 7 px per offset into its text node, so "the same place" is checkable.
  const real = Range.prototype.getClientRects;
  beforeEach(() => {
    Range.prototype.getClientRects = function (this: Range) {
      const left = 7 * this.startOffset;
      return [{ left, top: 0, width: 0, height: 18, right: left, bottom: 18, x: left, y: 0 }] as unknown as DOMRectList;
    };
  });
  afterEach(() => void (Range.prototype.getClientRects = real));
  it("focus moves to the +N list: the other window still shows this window's caret, dimmed, at the same place", async () => {
    render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    await waitFor(() => expect(editable()).toBeTruthy(), { timeout: 10_000 });
    const held = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: s.me.id });
    const mine = held.provider.awareness;
    held.release();
    // Nine others, so the header has "+1" (states straight into this window's awareness, as DocsPage.test does).
    for (let i = 0; i < 9; i++) {
      const p = new Awareness(new Y.Doc());
      p.setLocalState({ user: { id: `0190a000-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`, name: `Person ${i}`, email: `p${i}@example.com`, color: "#2b8a3e", mode: "viewing" } });
      applyAwarenessUpdate(mine, encodeAwarenessUpdate(p, [p.clientID]), "test");
    }
    // The other window (the same person's laptop: the fake room takes presence under the socket's own person).
    const { peer } = await peerAt();
    const other = document.createElement("div");
    document.body.append(other);
    render(<LiveStatic Static={DocStatic} ydoc={peer.doc} synced visible initial={null} base={{ width: "narrow" }} awareness={peer.awareness} />, { container: other });
    // This window's caret: the editor focused, after "pump " (offset 5). Found by its editable root: until the editor
    // has painted, DocStatic's look-alike body (no editor) is the host's first .ProseMirror.
    const ed = editable()!.editor!;
    act(() => ed.view.focus());
    act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, 1 + 5))));
    await settle();
    const theirs = () => other.querySelector<HTMLElement>(`.dx-vcaret[data-client="${mine.clientID}"]`);
    await waitFor(() => expect(theirs()).toBeTruthy());
    expect(theirs()!.hasAttribute("data-dim")).toBe(false);
    const placed = () => `${theirs()!.style.left} ${theirs()!.style.top}`;
    const where = placed();
    expect(where).toBe(`${7 * 5}px 0px`);
    // Focus goes into the "+1" list: the editor blurs, its caret stays for the other window, dimmed and unlabelled.
    fireEvent.click(await within(screen.getByRole("group", { name: /^Here now:/ })).findByRole("button", { name: "+1" }));
    expect(screen.getByRole("dialog", { name: "Here now" }).contains(document.activeElement)).toBe(true);
    await settle();
    await waitFor(() => expect(theirs()?.hasAttribute("data-dim")).toBe(true));
    expect(theirs()!.hasAttribute("data-active")).toBe(false);
    expect(placed()).toBe(where);
    peer.destroy();
    other.remove();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
