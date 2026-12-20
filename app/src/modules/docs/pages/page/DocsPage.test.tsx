// @vitest-environment jsdom
// docs.page put together: the action row, rail, comments, share and a link's thread, against the fake server.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsavedLine } from "./RoomLine";
import { refusedWords } from "../../data/liveCodes";
import * as Y from "yjs";
import { cache, events } from "../../data/store";
import { wouldWarn } from "../../data/leave";
import { otherPopoverOpen } from "../../editor/impl/features/format/bubble/rules";
import { docsHref, docsRef } from "../../shell/nav";
import { SCHEMA_VERSION } from "../../schema/spec";
import type { DocEditorApi, DocEditorProps, DocStaticProps } from "../../shell/editorApi";
import type { Level, Page } from "../../data/types";

// The editor as the page sees it: a stand-in honouring docs-editor's contract (Comment in its selection menu and
// ⌥⌘M call onCommentSelection, only when the prop is passed). The real editor is exercised in the Copper pass.
const ANCHOR = { start: { item: { client: 1, clock: 2 } }, end: { item: { client: 1, clock: 9 } }, quote: "boiler valve" };
const seen: { props: DocEditorProps | null; toolbar: boolean; renders: boolean[]; still: DocStaticProps | null } = { props: null, toolbar: false, renders: [], still: null };
function FakeEditor(p: DocEditorProps) {
  // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
  seen.props = p;
  seen.renders.push(!!p.readOnly);
  const pick = p.onCommentSelection;
  useEffect(() => {
    if (!pick) return;
    const key = (e: KeyboardEvent) => {
      if (!(e.altKey && (e.metaKey || e.ctrlKey) && e.code === "KeyM")) return;
      e.preventDefault();
      pick({ anchor: ANCHOR, text: ANCHOR.quote, rect: new DOMRect(), blockIds: [] });
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  }, [pick]);
  const bar = seen.toolbar && p.toolbarSlot ? createPortal(<div role="toolbar" aria-label="Formatting" />, p.toolbarSlot) : null;
  return <div className="os-doc-body" contentEditable={!p.readOnly}>{bar}</div>;
}
// Enough of the editor's API for the page to treat it as up (every method a no-op).
const upApi = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : k === "getOutline" ? () => [] : () => null) }) as DocEditorApi;
const warm = vi.hoisted(() => ({ preload: vi.fn(), saveData: false, loadEditor: vi.fn(), mod: null as unknown }));
const editorModule = () => warm.mod;
vi.mock("../../shell/editorApi", async (orig) => {
  const real = await orig<typeof import("../../shell/editorApi")>();
  const mod = { DocEditor: FakeEditor, DocStatic: (p: DocStaticProps) => ((seen.still = p), <div className="os-doc-body" data-static="true" />) };
  warm.mod = mod;
  warm.loadEditor.mockImplementation(() => Promise.resolve(mod));
  return { ...real, loadEditor: warm.loadEditor, loadStatic: () => Promise.resolve(mod), preloadEditor: warm.preload, saveData: () => warm.saveData };
});
import { FakeDocsServer } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import { viewProps } from "../home/viewTesting";
import { installCommentRoutes, seedComment } from "./comments/fakeComments";
import { installPageRoutes } from "./rail/fakePage";
import { resetRailState } from "./rail";
import { installShareRoutes } from "../../shell/share/fakeShare";
import DocsPage from "./DocsPage";
import { MoveCopyDialog } from "./actions";
import { acquireLiveDoc, releaseAllLiveDocs } from "../../data/liveDoc";
import { setDocsOwner } from "../../host/docsHost";
import { checkDocsOwner, resetDocsOwner, watchDocsOwner } from "../../data/person";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { LiveProvider } from "../../data/live";
import { COLORS } from "./presence";
import { paths } from "../../data/client";
import { trashPage } from "../../data/actions";

const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;

let s: FakeDocsServer;
let pageId: string;

beforeEach(() => {
  resetRailState();
  s = new FakeDocsServer();
  installPageRoutes(s);
  installCommentRoutes(s);
  installShareRoutes(s);
  seen.props = null;
  seen.toolbar = false;
  seen.renders = [];
  seen.still = null;
  warm.preload.mockClear();
  warm.loadEditor.mockClear();
  warm.saveData = false;
  (window as { requestIdleCallback?: unknown }).requestIdleCallback = (f: () => void) => setTimeout(f, 0);
  (window as { cancelIdleCallback?: unknown }).cancelIdleCallback = (h: number) => clearTimeout(h);
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  // No release-grace timer of a page's live doc outlives the file (it would fire after the test DOM is gone).
  releaseAllLiveDocs();
  setDocsTransport(null);
});

const show = (params: Record<string, string>) => render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId, ...params })} />);
const composers = () => screen.queryAllByRole("textbox", { name: "Comment on the selected text" });
const commentKey = () => fireEvent.keyDown(window, { key: "µ", code: "KeyM", ctrlKey: true, altKey: true });
/** A server without GET /events (404: the stream never opens, so it never goes live). */
/** Holds the GETs of `path` until `open()`; counts the ones asked and the ones answered. */
function holdReads(path: string): { asked: number; answered: number; open(): void } {
  const held: { release?: () => void } = {};
  const gate = new Promise<void>((r) => {
    held.release = r;
  });
  const reads = { asked: 0, answered: 0, open: () => held.release?.() };
  const answer = s.request.bind(s) as (...a: Parameters<FakeDocsServer["request"]>) => Promise<unknown>;
  s.request = (async (...a: Parameters<FakeDocsServer["request"]>) => {
    if (a[0] !== "GET" || !a[1].startsWith(path)) return answer(...a);
    reads.asked += 1;
    await gate;
    const r = await answer(...a);
    reads.answered += 1;
    return r;
  }) as FakeDocsServer["request"];
  return reads;
}

const withoutEvents = () => (s.stream = (h) => (queueMicrotask(() => h.closed(1006, "404")), () => {}));
const atLevel = async (level: Level) => {
  s.pages.get(pageId)!.meta.my_level = level;
  show({});
  if (level === "view") return waitFor(() => expect(document.querySelector("[data-static='true']")).toBeTruthy());
  await waitFor(() => expect(seen.props?.synced ?? seen.props).toBeTruthy());
  // The render that showed it may not have run its effects yet (the stand-in's key listener): let them run.
  await act(async () => {});
};

describe("docs.page", () => {
  it("the editor waits for the person (GET /docs/me): its per-person state never binds to an unknown one", async () => {
    cache.clear();
    let answer!: () => void;
    // oxlint-disable-next-line eslint/no-unused-vars -- kept for the test's reading, as in the Folio source
    const later = new Promise<void>((r) => (answer = r));
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => (path === "/me" && (await later), send(m, path, body))) as typeof s.request;
    show({});
    // Meanwhile the live doc is drawn read-only (the viewers' renderer); the editor isn't mounted.
    await waitFor(() => expect(seen.still).toBeTruthy());
    // Long enough for the editor's code (a resolved module here) to be in and mounted, were it allowed to.
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(seen.props).toBeNull();
    answer();
    await waitFor(() => expect(seen.props).toBeTruthy());
    expect(seen.props!.user.id).toBe(s.me.id);
    expect(seen.props!.user.id).not.toBe("anonymous");
  });

  it("shows the title with the action row, opens Share, and toggles the rail", async () => {
    show({});
    expect(((await screen.findByLabelText("Page title")) as HTMLTextAreaElement).value).toBe("Pump spec");
    // Every host popover over the editor says so (data-os-popover): the editor's selection menu stays away meanwhile.
    expect(otherPopoverOpen()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /^Share/ }));
    const dialog = await screen.findByRole("dialog", { name: /Share Pump spec/ });
    expect(dialog).toBeTruthy();
    expect(otherPopoverOpen()).toBe(true);
    fireEvent.click(within(dialog).getAllByRole("button", { name: /close/i })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(otherPopoverOpen()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(otherPopoverOpen()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(otherPopoverOpen()).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /^(Add|Change) icon$/ }));
    expect(otherPopoverOpen()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^(Add|Change) icon$/ }));
    await waitFor(() => expect(otherPopoverOpen()).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    expect(await screen.findByRole("complementary")).toBeTruthy();
  });

  it("a link naming a comment thread opens the rail on Comments with that thread", async () => {
    const c = seedComment(s, pageId, { text: "Is 40 bar right?" });
    show({ t: c.thread_id ?? c.id });
    expect(await screen.findByText("Is 40 bar right?")).toBeTruthy();
    await act(async () => {});
    expect(screen.getByRole("complementary")).toBeTruthy();
  });

  it("one ⌥⌘M opens exactly one composer (the editor owns the key; the page adds no handler)", async () => {
    await atLevel("edit");
    commentKey();
    await waitFor(() => expect(composers()).toHaveLength(1));
    expect(screen.getByRole("complementary")).toBeTruthy();
  });

  it("view level: the editor's code is never loaded, and the key opens nothing", async () => {
    await atLevel("view");
    expect(warm.loadEditor).not.toHaveBeenCalled();
    expect(seen.props).toBeNull();
    commentKey();
    await act(async () => {});
    expect(composers()).toHaveLength(0);
  });

  it("read-only comment level: the selection menu's Comment creates an inline thread", async () => {
    await atLevel("comment");
    expect(seen.props!.readOnly).toBe(true);
    act(() => seen.props!.onCommentSelection!({ anchor: ANCHOR, text: ANCHOR.quote, rect: new DOMRect(), blockIds: [] }));
    const box = await waitFor(() => composers()[0] as HTMLTextAreaElement);
    fireEvent.change(box, { target: { value: "Which valve?", selectionStart: 12, selectionEnd: 12 } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(s.comments).toHaveLength(1));
    expect(s.comments[0]).toMatchObject({ kind: "inline", anchor: { quote: "boiler valve" } });
  });

  it("the editor's anchor report marks threads whose text was removed; the next open of the page starts clean", async () => {
    const c = seedComment(s, pageId, { text: "Which valve?", kind: "inline", anchor: { ...ANCHOR, blockId: "b1", offset: 4 } });
    s.pages.get(pageId)!.meta.my_level = "edit";
    show({ t: c.thread_id });
    await waitFor(() => expect(seen.props?.comments?.map((t) => t.id)).toEqual([c.thread_id]));
    expect(seen.props!.comments![0]!.anchor).toMatchObject({ blockId: "b1", offset: 4 });
    expect(await screen.findByText("Which valve?")).toBeTruthy();
    expect(screen.queryByText("The text this was about was removed")).toBeNull();
    act(() => seen.props!.onAnchorsResolved!({ placed: [], orphaned: [c.thread_id] }));
    expect(await screen.findByText("The text this was about was removed")).toBeTruthy();
    act(() => seen.props!.onAnchorsResolved!({ placed: [c.thread_id], orphaned: [] }));
    await waitFor(() => expect(screen.queryByText("The text this was about was removed")).toBeNull());
    act(() => seen.props!.onAnchorsResolved!({ placed: [], orphaned: [c.thread_id] }));
    await screen.findByText("The text this was about was removed");
    cleanup();
    show({ t: c.thread_id });
    expect(await screen.findByText("Which valve?")).toBeTruthy();
    expect(screen.queryByText("The text this was about was removed")).toBeNull();
  });

  it("viewers' static body gets the thread ids and reports back the same way", async () => {
    const c = seedComment(s, pageId, { text: "Old note", kind: "inline", anchor: ANCHOR });
    await atLevel("view");
    await waitFor(() => expect(seen.still?.threads).toEqual([c.thread_id]));
    show({ t: c.thread_id });
    act(() => seen.still!.onAnchorsResolved!({ placed: [], orphaned: [c.thread_id] }));
    expect((await screen.findAllByText("The text this was about was removed")).length).toBeGreaterThan(0);
  });

  it("a selection anchor keeps blockId and offset and leaves out the editor's nulls", async () => {
    await atLevel("comment");
    act(() => seen.props!.onCommentSelection!({ anchor: { ...ANCHOR, blockId: null, offset: 7 }, text: ANCHOR.quote, rect: new DOMRect(), blockIds: [] } as never));
    const box = await waitFor(() => composers()[0] as HTMLTextAreaElement);
    fireEvent.change(box, { target: { value: "Which one?", selectionStart: 10, selectionEnd: 10 } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(s.comments).toHaveLength(1));
    expect(s.comments[0]!.anchor).toEqual({ ...ANCHOR, offset: 7 });
  });

  it("uploads not in the page yet: closing the tab asks first, until they land", async () => {
    await atLevel("edit");
    expect(wouldWarn()).toBe(false);
    act(() => seen.props!.onUploadsPending!(2));
    expect(wouldWarn()).toBe(true);
    act(() => seen.props!.onUploadsPending!(0));
    expect(wouldWarn()).toBe(false);
  });

  it("warms the editor's code at idle only for people who can edit, never on Save-Data", async () => {
    await atLevel("view");
    await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(warm.preload).not.toHaveBeenCalled();
    cleanup();
    warm.saveData = true;
    await atLevel("edit");
    await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(warm.preload).not.toHaveBeenCalled();
    cleanup();
    warm.saveData = false;
    await atLevel("edit");
    await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(warm.preload).toHaveBeenCalledOnce();
  });

  it("the toolbar's room: none below edit; at edit held from the first paint, whatever the editor's timing", async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const slot = () => document.querySelector<HTMLElement>(".dx-toolbar-slot");
    await atLevel("view");
    expect(slot()).toBeNull();
    cleanup();
    await atLevel("comment");
    expect(slot()).toBeNull();
    expect(seen.props!.toolbarSlot ?? null).toBeNull();
    cleanup();
    // The editor's code arrives late: the room is there before it and stays through ready and the toolbar.
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    let release = () => {};
    warm.loadEditor.mockImplementationOnce(() => new Promise((r) => (release = () => r(editorModule()))));
    s.pages.get(pageId)!.meta.my_level = "edit";
    show({});
    await waitFor(() => expect(slot()?.classList.contains("is-edit")).toBe(true));
    act(() => release());
    await waitFor(() => expect(seen.props!.toolbarSlot).toBe(slot()));
    act(() => seen.props!.onReady!(upApi));
    expect(slot()!.classList.contains("is-edit")).toBe(true);
    cleanup();
    seen.toolbar = true;
    await atLevel("edit");
    await waitFor(() => expect(within(slot()!).getByRole("toolbar")).toBeTruthy());
    act(() => seen.props!.onReady!(upApi));
    expect(slot()!.classList.contains("is-edit")).toBe(true);
  });

  it("the editor's code failing to load takes the toolbar's room with one line, the page stays readable", async () => {
    warm.loadEditor.mockImplementationOnce(() => Promise.reject(new Error("chunk failed")));
    s.pages.get(pageId)!.meta.my_level = "edit";
    show({});
    expect(await screen.findByText("Editing didn't load. The page is shown read-only.")).toBeTruthy();
    expect(document.querySelectorAll(".dx-toolbar-slot.is-edit")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("Move: an older server without the dry run refuses on the try (403 docs_move_widens): the dialog says only an admin can", async () => {
    const restricted = s.addPage("ENG", "Payroll", null, { restricted: true });
    const kid = s.addPage("ENG", "Rates", restricted.id);
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => ((body as { dry_run?: boolean } | undefined)?.dry_run ? {} : send(m, path, body))) as typeof s.request;
    const onDone = vi.fn();
    render(<MoveCopyDialog page={s.page(kid.id)} mode="move" onClose={vi.fn()} onDone={onDone} />);
    fireEvent.click(await screen.findByRole("option", { name: /Top level of Engineering/ }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Move here" })));
    expect((await screen.findByRole("status")).textContent).toMatch(/^Moving it there would let more people see it, so only an admin of the page can move it there\./);
    expect(screen.queryByRole("button", { name: /^Move (here|anyway)$/ })).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(s.pages.get(kid.id)!.meta.parent_id).toBe(restricted.id);
  });

  it("the unsaved-changes line says why in one sentence", async () => {
    expect(unsavedLine(3, null, "Your access is now view.")).toBe("3 changes not saved, your access is now view.");
    expect(unsavedLine(1, 4403, "You no longer have access to this page.")).toBe("1 change not saved: you no longer have access to this page.");
    expect(unsavedLine(2, null, "Omega Star couldn't save them. Copy them, then reload the page.")).toBe("2 changes not saved: Omega Star couldn't save them. Copy them, then reload the page.");
    expect(unsavedLine(1, null, refusedWords("room_too_deep"))).toBe("1 change not saved: Omega Star couldn't store them because they nest content deeper than a page allows. Copy them, then reload the page.");
    expect(refusedWords("__proto__")).toBe(refusedWords("room_update_unsupported"));
    expect(refusedWords("invalid message")).toMatch(/didn't reach the server intact\. Copy them/);
  });

  it("the header of a page last edited by an agent writing for no person (candidate A): 'Updated … by Scribe'", async () => {
    Object.assign(s.pages.get(pageId)!.meta, { updatedBy: null, updatedByAgent: { id: "0190a000-0000-7000-8000-00000000a9e1", name: "Scribe" } });
    await atLevel("view");
    const updated = (await screen.findByText(/^Updated/)).closest(".dx-meta-item")!;
    expect(updated.textContent).toMatch(/ by Scribe$/);
    expect(document.querySelector(".dx-meta")!.textContent).not.toMatch(/Someone|undefined/);
  });

  it("the page body is drawn for the signed-in person (DocStatic `person`), and for the next one after a switch", async () => {
    const [A, B] = ["0190a000-0000-7000-8000-0000000000e1", "0190a000-0000-7000-8000-0000000000e2"];
    let who = A;
    resetDocsOwner();
    setDocsOwner(() => who);
    watchDocsOwner();
    await atLevel("view");
    await waitFor(() => expect(seen.still?.person).toBe(A));
    who = B;
    act(() => checkDocsOwner());
    await waitFor(() => expect(seen.still?.person).toBe(B));
    resetDocsOwner();
    setDocsOwner(() => null);
  });

  it("a page past 75 % of the limit (type 103): one plain line saying how full, editing stays on", async () => {
    s.acks = true;
    s.full.set(pageId, { bytes: 27 * 1_048_576, limit: 32 * 1_048_576 });
    await atLevel("edit");
    expect(await screen.findByText("This page is 84% full (27 of 32 MB). Put big tables and images on their own pages to keep it editable.")).toBeTruthy();
    await waitFor(() => expect(seen.props!.readOnly).toBe(false));
  });

  it("content the editor cannot show: a newer schema asks to reload; otherwise it says so and locks the toolbar's room", async () => {
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.onSchemaMismatch).toBeTruthy());
    act(() => seen.props!.onSchemaMismatch!(new Error("unknown node"), { nodes: ["futureWidget"], marks: ["glow"], count: 2 }));
    expect(await screen.findByText("This page holds 2 parts that cannot be shown. It is read-only until it is repaired.")).toBeTruthy();
    expect(document.querySelector(".dx-toolbar-slot.is-edit")).toBeNull();
    // The unknown content went (a peer removed it): the editor is live again, the line goes, the room comes back.
    act(() => seen.props!.onSchemaRecovered!());
    await waitFor(() => expect(screen.queryByText(/cannot be shown/)).toBeNull());
    expect(document.querySelector(".dx-toolbar-slot.is-edit")).toBeTruthy();
    cleanup();
    s.pages.get(pageId)!.meta.schema_version = SCHEMA_VERSION + 1;
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.onSchemaMismatch).toBeTruthy());
    act(() => seen.props!.onSchemaMismatch!(new Error("unknown node"), { nodes: ["futureWidget"], marks: [], count: 1 }));
    expect(await screen.findByText(/A newer version of Omega Star wrote this page/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("4403 takes the page away: body and editor go, the reason with a lock is the whole body, unsaved text stays behind Copy", async () => {
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.readOnly).toBe(false));
    const ydoc = seen.props!.ydoc;
    s.dropWrites = 1;
    act(() => {
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText("my last words")]);
      ydoc.getXmlFragment("default").push([p]);
    });
    act(() => s.kick(pageId, 4403));
    expect(await screen.findByText(/^\d+ changes? not saved: you no longer have access to this page\.$/)).toBeTruthy();
    expect(document.querySelector(".os-doc-body")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy my unsent text" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Pump spec" })).toBeTruthy();
    await waitFor(() => expect(ydoc.isDestroyed).toBe(true));
    expect(cache.peek(`/pages/${pageId}`)).toBeUndefined();
    // What they can do next, and their unsaved text is only in this tab: closing it asks first.
    expect(wouldWarn()).toBe(true);
    expect(screen.getByRole("link", { name: "Go to Engineering" }).getAttribute("href")).toBe(docsHref(docsRef.space("ENG")));
    fireEvent.click(screen.getByRole("button", { name: "Request access" }));
    expect(await screen.findByRole("button", { name: "Send request" })).toBeTruthy();
    cleanup();
    expect(wouldWarn()).toBe(false);
  });

  it("4404 for a page the tree no longer lists: no title either, only the reason", async () => {
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.readOnly).toBe(false));
    s.pages.delete(pageId);
    act(() => s.kick(pageId, 4404));
    expect(await screen.findByText("This page was moved to the trash or deleted.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Pump spec" })).toBeNull());
    expect(document.querySelector(".os-doc-body")).toBeNull();
    expect(screen.queryByRole("button", { name: "Request access" })).toBeNull();
    expect(await screen.findByRole("link", { name: "Go to Engineering" })).toBeTruthy();
    expect(wouldWarn()).toBe(false);
  });

  it("a page in the trash, for a reader: its title, why, and the way to its space; no Restore", async () => {
    await atLevel("view");
    act(() => cache.set<Page>(paths.page(pageId), (p) => p && { ...p, deleted_at: new Date().toISOString() }));
    expect(await screen.findByRole("link", { name: "Go to Engineering" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Engineering" }).getAttribute("href")).toBe(docsHref(docsRef.space("ENG")));
    expect(screen.getByRole("heading", { name: "Pump spec" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    expect(document.querySelector(".os-doc-body")).toBeNull();
  });

  it("a page in the trash, for an editor: Restore brings the page back in place, live again", async () => {
    await atLevel("edit");
    await act(() => trashPage("ENG", pageId));
    expect(document.querySelector(".os-doc-body")).toBeNull();
    expect(screen.getByRole("link", { name: "Go to Engineering" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(seen.props?.synced).toBe(true));
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    expect(s.pages.get(pageId)!.meta.deleted_at).toBeNull();
    expect(seen.props!.readOnly).toBe(false);
  });

  it("4409 edit → comment: read-only in the same tick as the close, before the level is read again; then the meta says why", async () => {
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.readOnly).toBe(false));
    s.pages.get(pageId)!.meta.my_level = "comment";
    act(() => s.kick(pageId, 4409));
    expect(seen.props!.readOnly).toBe(true);
    expect(await screen.findByText("You can comment")).toBeTruthy();
    expect(seen.renders.slice(seen.renders.lastIndexOf(false) + 1).every(Boolean)).toBe(true);
    expect(seen.props!.readOnly).toBe(true);
  });

  describe("others on the page (multiplayer)", () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const people = (n: number, aw: Awareness) =>
      Array.from({ length: n }, (_, i) => {
        const peer = new Awareness(new Y.Doc());
        const id = `0190a000-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`;
        peer.setLocalState({ user: { id, name: `Person ${i}`, email: `p${i}@example.com`, color: COLORS[i], colorAt: 1000 + i, mode: i % 2 ? "viewing" : "editing" } });
        applyAwarenessUpdate(aw, encodeAwarenessUpdate(peer, [peer.clientID]), "test");
        return peer;
      });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const roomAwareness = () => {
      const held = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: s.me.id });
      const aw = held.provider.awareness;
      held.release();
      return aw;
    };
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const collabApi = () => {
      const fn = { jumpTo: vi.fn(() => true), follow: vi.fn(), setCommenting: vi.fn() };
      const api = new Proxy(fn, { get: (t, k) => (k === "then" ? undefined : k in t ? t[k as keyof typeof t] : k === "getOutline" ? () => [] : () => null) });
      return { fn, api: api as unknown as DocEditorApi };
    };
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const header = () => screen.getByRole("group", { name: /^Here now:/ });

    it("ten others: eight faces with their caret colour and editing/viewing, then +2; a click jumps, a double-click follows", async () => {
      await atLevel("edit");
      const { fn, api } = collabApi();
      act(() => seen.props!.onReady!(api));
      const peers = people(10, roomAwareness());
      await waitFor(() => expect(within(header()).getAllByRole("button", { name: / · (editing|viewing)$/ })).toHaveLength(8));
      const faces = within(header()).getAllByRole("button", { name: / · (editing|viewing)$/ });
      expect(faces.map((f) => f.getAttribute("aria-label"))).toEqual(Array.from({ length: 8 }, (_, i) => `Person ${i} · ${i % 2 ? "viewing" : "editing"}`));
      expect(faces.map((f) => f.querySelector<HTMLElement>(".dx-here-dot")!.style.background)).toEqual(COLORS.slice(0, 8).map(rgb));
      expect(within(header()).getByRole("button", { name: "+2" })).toBeTruthy();
      // The editor draws carets itself: no reader's layer.
      expect(document.querySelector(".dx-carets")).toBeNull();
      fireEvent.click(faces[3]!);
      expect(fn.jumpTo).toHaveBeenLastCalledWith(peers[3]!.clientID);
      fireEvent.doubleClick(faces[1]!);
      expect(fn.follow).toHaveBeenLastCalledWith(peers[1]!.clientID);
      expect(await screen.findByText("Following Person 1 · Esc to stop")).toBeTruthy();
      // Esc anywhere on the page stops it; the line goes.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(fn.follow).toHaveBeenLastCalledWith(null);
      await waitFor(() => expect(screen.queryByText(/^Following /)).toBeNull());
    });

    it("a mouse double-click on a face follows and never jumps first (that jump scrolled the header from under the second click); a lone click jumps", async () => {
      await atLevel("edit");
      const { fn, api } = collabApi();
      act(() => seen.props!.onReady!(api));
      const peers = people(2, roomAwareness());
      await waitFor(() => expect(within(header()).getAllByRole("button", { name: / · (editing|viewing)$/ })).toHaveLength(2));
      const [a, b] = within(header()).getAllByRole("button", { name: / · (editing|viewing)$/ });
      fireEvent.click(a!, { detail: 1 });
      fireEvent.click(a!, { detail: 2 });
      fireEvent.doubleClick(a!, { detail: 2 });
      expect(fn.follow).toHaveBeenLastCalledWith(peers[0]!.clientID);
      await act(() => new Promise((r) => setTimeout(r, 400)));
      expect(fn.jumpTo).not.toHaveBeenCalled();
      fireEvent.click(b!, { detail: 1 });
      expect(fn.jumpTo).not.toHaveBeenCalled();
      await waitFor(() => expect(fn.jumpTo).toHaveBeenLastCalledWith(peers[1]!.clientID));
    });

    it("a peer with no room-colour claim (a raw client, an MCP agent): its dot takes the room rule's colour from this window's view, as its caret does", async () => {
      await atLevel("edit");
      const aw = roomAwareness();
      const claimed = new Awareness(new Y.Doc());
      claimed.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002c1", name: "Claimed", email: "c@example.com", color: COLORS[0], colorAt: 5, mode: "editing" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(claimed, [claimed.clientID]), "test");
      const raw = new Awareness(new Y.Doc());
      raw.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002c2", name: "Raw client", email: "r@example.com", color: COLORS[0] } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(raw, [raw.clientID]), "test");
      await waitFor(() => expect(header().querySelectorAll(".dx-here-face")).toHaveLength(2));
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
      const dot = (name: string) => header().querySelector<HTMLElement>(`.dx-here-face[title^="${name}"] .dx-here-dot`)!.style.background;
      // Index 0 is claimed; the unclaimed one takes the lowest free (1), not the colour it published.
      expect([dot("Claimed"), dot("Raw client")]).toEqual([rgb(COLORS[0]!), rgb(COLORS[1]!)]);
    });

    it("+N lists everyone; Follow there follows; the editor's own stop (typing, a click, the person leaving) clears the line", async () => {
      await atLevel("edit");
      const { fn, api } = collabApi();
      act(() => seen.props!.onReady!(api));
      const peers = people(10, roomAwareness());
      await screen.findByRole("group", { name: /^Here now:/ });
      fireEvent.click(await within(header()).findByRole("button", { name: "+2" }));
      const list = screen.getByRole("dialog", { name: "Here now" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(10);
      fireEvent.click(within(list).getByRole("button", { name: "Follow Person 9" }));
      expect(fn.follow).toHaveBeenLastCalledWith(peers[9]!.clientID);
      expect(await screen.findByText("Following Person 9 · Esc to stop")).toBeTruthy();
      // Not in the page header (it scrolls away): its own sticky line in the page column, under the action row.
      const line = screen.getByText("Following Person 9 · Esc to stop");
      expect(line.closest(".dx-head")).toBeNull();
      expect(line.parentElement?.classList.contains("dx-page-main")).toBe(true);
      // The list closed itself: no Esc needed to close it (that Esc would stop the follow just started).
      expect(screen.queryByRole("dialog", { name: "Here now" })).toBeNull();
      act(() => (seen.props as unknown as { onFollowChange(c: number | null): void }).onFollowChange(null));
      await waitFor(() => expect(screen.queryByText(/^Following /)).toBeNull());
      // The editor starting a follow (its own path) shows the line too.
      act(() => (seen.props as unknown as { onFollowChange(c: number | null): void }).onFollowChange(peers[4]!.clientID));
      expect(await screen.findByText("Following Person 4 · Esc to stop")).toBeTruthy();
    });

    it("a person's two windows are one face (the one heard from last); agents are marked; a reader's faces jump and follow too", async () => {
      await atLevel("view");
      const aw = roomAwareness();
      const a = new Awareness(new Y.Doc());
      a.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002aa", name: "Grace Hopper", email: "g@example.com", color: COLORS[2], mode: "viewing" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(a, [a.clientID]), "test");
      const b = new Awareness(new Y.Doc());
      b.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002aa", name: "Grace Hopper", email: "g@example.com", color: COLORS[2], mode: "editing" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(b, [b.clientID]), "test");
      const bot = new Awareness(new Y.Doc());
      bot.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002bb", name: "", color: COLORS[5] }, agent: { id: "0190a000-0000-7000-8000-0000000002bb", name: "Scribe" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(bot, [bot.clientID]), "test");
      await waitFor(() => expect(header().getAttribute("aria-label")).toBe("Here now: Grace Hopper, Scribe (agent)"));
      // A reader jumps to and follows the carets it draws (viewerCarets.tsx), as an editor does.
      expect(within(header()).getAllByRole("button", { name: / · editing$/ })).toHaveLength(2);
      expect([...header().querySelectorAll(".dx-here-face")].map((f) => f.getAttribute("title"))).toEqual(["Grace Hopper · editing", "Scribe (agent) · editing"]);
      // Their carets are drawn over the reader's text from the same room (viewerCarets.test.tsx has the drawing).
      expect(document.querySelector(".dx-carets[aria-hidden='true']")).toBeTruthy();
    });

    it("others see 'is commenting' while this window has an inline comment open: on when it opens, off when posted or cancelled", async () => {
      await atLevel("comment");
      const { fn, api } = collabApi();
      act(() => seen.props!.onReady!(api));
      act(() => seen.props!.onCommentSelection!({ anchor: ANCHOR, text: ANCHOR.quote, rect: new DOMRect(), blockIds: [] }));
      const box = await waitFor(() => composers()[0] as HTMLTextAreaElement);
      expect(fn.setCommenting.mock.calls).toEqual([[true]]);
      fireEvent.change(box, { target: { value: "Which valve?", selectionStart: 12, selectionEnd: 12 } });
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      await waitFor(() => expect(fn.setCommenting.mock.calls).toEqual([[true], [false]]));
      act(() => seen.props!.onCommentSelection!({ anchor: ANCHOR, text: ANCHOR.quote, rect: new DOMRect(), blockIds: [] }));
      await waitFor(() => expect(composers()).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(fn.setCommenting.mock.calls).toEqual([[true], [false], [true], [false]]));
    });

    it("an agent acting for a person is visibly an agent: the person's face with the agent mark, named '<agent> (agent) for <person>'", async () => {
      await atLevel("view");
      const aw = roomAwareness();
      const scribe = new Awareness(new Y.Doc());
      scribe.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002aa", name: "Grace Hopper", email: "g@example.com", color: COLORS[2], mode: "editing" }, agent: { id: "0190a000-0000-7000-8000-0000000002cc", name: "Scribe" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(scribe, [scribe.clientID]), "test");
      const grace = new Awareness(new Y.Doc());
      grace.setLocalState({ user: { id: "0190a000-0000-7000-8000-0000000002dd", name: "Ada Lovelace", email: "a@example.com", color: COLORS[3], mode: "viewing" } });
      applyAwarenessUpdate(aw, encodeAwarenessUpdate(grace, [grace.clientID]), "test");
      await screen.findByRole("group", { name: /^Here now:/ });
      const face = await within(header()).findByRole("button", { name: "Scribe (agent) for Grace Hopper · editing" });
      // The person's initials (whose agent it is) with the mark on them; a person alone has no mark.
      expect(face.querySelector(".dx-avatar")?.textContent).toBe("GH");
      expect(face.querySelector(".dx-here-agent svg")).toBeTruthy();
      const ada = within(header()).getByRole("button", { name: "Ada Lovelace · viewing" });
      expect(ada.querySelector(".dx-here-agent")).toBeNull();
      expect(header().getAttribute("aria-label")).toContain("Scribe (agent) for Grace Hopper");
    });

    it("a reader's +N list: everyone, each with Follow, focus inside it, Escape closes it", async () => {
      await atLevel("view");
      people(9, roomAwareness());
      await screen.findByRole("group", { name: /^Here now:/ });
      fireEvent.click(await within(header()).findByRole("button", { name: "+1" }));
      const list = screen.getByRole("dialog", { name: "Here now" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(9);
      expect(within(list).getAllByRole("button", { name: /^Follow Person \d$/ })).toHaveLength(9);
      expect(list.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Here now" })).toBeNull());
    });

    it("this window says whether it edits or reads, merged into what the editor claimed (its colour stays)", async () => {
      await atLevel("edit");
      const aw = roomAwareness();
      await waitFor(() => expect(aw.getLocalState()?.user).toMatchObject({ id: s.me.id, mode: "editing" }));
      act(() => aw.setLocalStateField("user", { ...aw.getLocalState()!.user, color: COLORS[7], colorAt: 42 }));
      s.me.avatar_url = "/api/v1/blobs/0190a000-0000-7000-8000-0000000003cc";
      act(() => cache.invalidate(paths.me()));
      await waitFor(() => expect(aw.getLocalState()?.user).toMatchObject({ avatar: s.me.avatar_url, color: COLORS[7], colorAt: 42, mode: "editing" }));
    });
  });

  it("two windows on a page: a comment stored by one reaches the other through the room (no events stream), thread and range", async () => {
    withoutEvents();
    await atLevel("edit");
    // The other window (a second device; the fake room keeps presence under the socket's own person).
    const peer = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
    peer.awareness.setLocalStateField("user", { id: s.me.id, name: "Ada (laptop)", email: s.me.email, color: COLORS[3] });
    peer.connect();
    await waitFor(() => expect(peer.current.synced).toBe(true));
    const theirs = () => (peer.awareness.getStates().get(roomClient()) as { comments?: { n: number } } | undefined)?.comments?.n;
    const roomClient = () => [...peer.awareness.getStates().keys()].find((c) => c !== peer.awareness.clientID)!;
    // They post (stored; no events stream here, as on a server without one) and say so in the room.
    const c = seedComment(s, pageId, { text: "Which valve?", kind: "inline", anchor: { ...ANCHOR, blockId: "b1", offset: 4 } });
    act(() => peer.awareness.setLocalStateField("comments", { n: 1 }));
    await waitFor(() => expect(seen.props?.comments?.map((t) => t.id)).toEqual([c.thread_id]));
    expect(seen.props!.comments![0]!.anchor).toMatchObject({ quote: "boiler valve", blockId: "b1", offset: 4 });
    // This window posts: the other hears its counter move.
    commentKey();
    const box = await waitFor(() => composers()[0] as HTMLTextAreaElement);
    fireEvent.change(box, { target: { value: "The 3/4 inch one", selectionStart: 16, selectionEnd: 16 } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(s.comments).toHaveLength(2));
    await waitFor(() => expect(theirs()).toBe(1));
    peer.destroy();
  });

  it("nine comment changes said in the room while a read of the thread list runs: two reads, and the last one shows", async () => {
    withoutEvents();
    await atLevel("edit");
    const peer = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
    peer.awareness.setLocalStateField("user", { id: s.me.id, name: "Ada (laptop)", email: s.me.email, color: COLORS[3] });
    peer.connect();
    await waitFor(() => expect(peer.current.synced).toBe(true));
    await waitFor(() => expect(s.calls.some((c) => c.startsWith(`GET /pages/${pageId}/comments`))).toBe(true));
    // The first read the room's word starts is held until the page has heard all nine changes. So each later change
    // comes while a read runs, whatever the machine's load.
    const reads = holdReads(`/pages/${pageId}/comments`);
    const heard = (n: number) => (seen.props?.awareness.getStates().get(peer.awareness.clientID) as { comments?: { n?: number } } | undefined)?.comments?.n === n;
    const threads: string[] = [];
    for (let n = 1; n <= 9; n++) {
      threads.push(seedComment(s, pageId, { text: `Change ${n}`, kind: "inline", anchor: { ...ANCHOR, blockId: "b1", offset: 4 } }).thread_id);
      act(() => peer.awareness.setLocalStateField("comments", { n }));
      await waitFor(() => expect(heard(n)).toBe(true));
    }
    expect(reads.asked).toBe(1);
    reads.open();
    // The eight changes heard during the first read fold into one more read, which answers with the ninth.
    await waitFor(() => expect(reads.answered).toBe(2), { timeout: 3000 });
    await waitFor(() => expect(new Set(seen.props?.comments?.map((t) => t.id))).toEqual(new Set(threads)));
    expect(reads.asked).toBe(2);
    peer.destroy();
  });

  it("with the event stream live, the room's word reads nothing more: the comment's event does the one read", async () => {
    await atLevel("edit");
    await waitFor(() => expect(events.status).toBe("live"));
    const peer = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
    peer.awareness.setLocalStateField("user", { id: s.me.id, name: "Ada (laptop)", email: s.me.email, color: COLORS[3] });
    peer.connect();
    await waitFor(() => expect(peer.current.synced).toBe(true));
    const reads = () => s.calls.filter((c) => c.startsWith(`GET /pages/${pageId}/comments`)).length;
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    const before = reads();
    const c = seedComment(s, pageId, { text: "Which valve?", kind: "inline", anchor: { ...ANCHOR, blockId: "b1", offset: 4 } });
    act(() => peer.awareness.setLocalStateField("comments", { n: 1 }));
    act(() => s.emit("comment", { page_id: pageId, comment_id: c.id, thread_id: c.thread_id, op: "created" }));
    await waitFor(() => expect(seen.props?.comments?.map((t) => t.id)).toEqual([c.thread_id]));
    await act(() => new Promise((r) => setTimeout(r, 1200)));
    expect(reads() - before).toBe(1);
    peer.destroy();
  });

  it("an inline comment posted by someone else reaches this open page with its range, no reload (the event, one read)", async () => {
    await atLevel("edit");
    const reads = () => s.calls.filter((c) => c.startsWith(`GET /pages/${pageId}/comments`)).length;
    const before = reads();
    const c = seedComment(s, pageId, { text: "Which valve?", kind: "inline", anchor: { ...ANCHOR, blockId: "b1", offset: 4 }, author: { id: "0190a000-0000-7000-8000-0000000004dd", email: "g@example.com", name: "Grace Hopper", avatar_url: null } });
    act(() => s.emit("comment", { page_id: pageId, comment_id: c.id, thread_id: c.thread_id, op: "created" }));
    await waitFor(() => expect(seen.props?.comments?.map((t) => t.id)).toEqual([c.thread_id]));
    expect(seen.props!.comments![0]!.anchor).toMatchObject({ quote: "boiler valve", blockId: "b1", offset: 4 });
    expect(reads()).toBe(before + 1);
  });

  it("Saved shows only once the room confirmed the change", async () => {
    await atLevel("edit");
    await waitFor(() => expect(seen.props!.readOnly).toBe(false));
    expect(screen.queryByText("Saved")).toBeNull();
    act(() => {
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText("typed")]);
      seen.props!.ydoc.getXmlFragment("default").push([p]);
    });
    expect(screen.getByText("Saving")).toBeTruthy();
    expect(await screen.findByText("Saved", {}, { timeout: 3000 })).toBeTruthy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
