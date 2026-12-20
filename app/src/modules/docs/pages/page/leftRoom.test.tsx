// @vitest-environment jsdom
// A page nobody shows opens no new socket.
// After the page is left, its room keeps the open socket for the release grace, so a quick return reuses it.
// When that socket closes in the grace, nothing starts a new one: no retry, no `online` nudge.
// Changes the server never confirmed are the one exception: the room reconnects to save them.
// Every wait is a latch the test opens or a fake timer it moves.

import * as Y from "yjs";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../data/client";
import { FakeDocsServer } from "../../data/fake";
import { RELEASE_GRACE_MS, heldDoc, liveDocCount, releaseAllLiveDocs } from "../../data/liveDoc";
import { cache, docs, setDocsTransport } from "../../data/store";
import type { SocketHandlers } from "../../data/transport";
import type { DocEditorProps } from "../../shell/editorApi";
import { viewProps } from "../home/viewTesting";
import DocsPage from "./DocsPage";
import { resetOpens } from "./open";

const seen = vi.hoisted(() => ({ built: 0 }));

/** The editor's place on the page: built once on the live doc, as DocEditor is. */
function Editor(p: DocEditorProps) {
  useEffect(() => void (seen.built += 1), []);
  return <div className="os-doc-live" data-guid={p.ydoc.guid} />;
}

vi.mock("../../shell/editorApi", async (orig) => {
  const real = await orig<object>();
  const mod = { DocEditor: Editor, DocStatic: () => <div data-static="true" /> };
  return { ...real, loadStatic: () => Promise.resolve(mod), loadEditor: () => Promise.resolve(mod), preloadEditor: () => {}, saveData: () => false };
});

let s: FakeDocsServer;
let pageId: string;
/** Every socket a room started, in order, with whether it is still open. */
let sockets: { id: string; open: boolean }[];

beforeEach(async () => {
  seen.built = 0;
  s = new FakeDocsServer();
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  sockets = [];
  const socket = s.socket;
  s.socket = (id: string, h: SocketHandlers) => {
    const mine = { id, open: true };
    sockets.push(mine);
    const end = (code: number, reason: string) => ((mine.open = false), h.closed(code, reason));
    const room = socket(id, { ...h, closed: end });
    return { send: (f) => room.send(f), close: () => ((mine.open = false), room.close()) };
  };
  setDocsTransport(s);
  await cache.fetch(paths.me(), () => docs().get(paths.me()));
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetOpens();
  releaseAllLiveDocs();
  setDocsTransport(null);
});

/** Shows the page until its room is live, then hands back its doc and a way to leave it (to another module). */
async function showPage() {
  const view = render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
  await waitFor(() => expect(seen.built).toBe(1));
  const doc = heldDoc(pageId)!;
  await waitFor(() => expect(s.storedVector(pageId)).not.toBeNull());
  expect(sockets).toEqual([{ id: pageId, open: true }]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { doc, leave: () => act(() => view.unmount()) };
}

const write = (d: Y.Doc, t: string) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(t)]);
  d.getXmlFragment("default").push([p]);
};

describe("a page nobody shows", () => {
  it("keeps its open socket for the grace, and starts no new one when it closes, on a retry or an online nudge", async () => {
    const { leave } = await showPage();
    leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(liveDocCount()).toBe(1);
    expect(sockets).toEqual([{ id: pageId, open: true }]);
    s.kick(pageId, 1006, "dropped");
    dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(RELEASE_GRACE_MS - 1);
    expect(sockets).toEqual([{ id: pageId, open: false }]);
    expect(liveDocCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(liveDocCount()).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  it("shown again in the grace after its socket closed: it joins again at once", async () => {
    const { doc, leave } = await showPage();
    leave();
    s.kick(pageId, 1006, "dropped");
    await vi.advanceTimersByTimeAsync(RELEASE_GRACE_MS - 1);
    expect(sockets).toHaveLength(1);
    vi.useRealTimers();
    render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
    await waitFor(() => expect(sockets).toEqual([{ id: pageId, open: false }, { id: pageId, open: true }]));
    expect(heldDoc(pageId)).toBe(doc);
  });

  it("with changes the server never confirmed: it reconnects to save them, then lets the room go", async () => {
    const { doc, leave } = await showPage();
    s.holdStores = true;
    write(doc, "typed just before leaving");
    leave();
    await vi.advanceTimersByTimeAsync(0);
    s.kick(pageId, 1006, "dropped");
    s.holdStores = false;
    // The provider's first retry comes within RETRY_MS[0] plus its jitter.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toEqual([{ id: pageId, open: false }, { id: pageId, open: false }]);
    expect(Y.decodeStateVector(s.storedVector(pageId)!).get(doc.clientID)).toBeGreaterThan(0);
    expect(liveDocCount()).toBe(0);
  });
});
