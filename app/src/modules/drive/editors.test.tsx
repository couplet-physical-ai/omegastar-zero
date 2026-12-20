// @vitest-environment happy-dom
//
// The in-app editors' frame against the in-memory Drive server (mock.ts) and an in-memory stand-in for the live rooms
// (editors/shared/testing.ts). It covers which files open in an editor, the Saved word, who is here, read-only,
// comments and share. It also covers filling the room and saving it into the file (the elected editor,
// or the server) and keeping both when the file changed outside the room. The New menu is tested too.
import { act, lazy, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

import { useTransport } from "../../api/client";
import { LiveProvider } from "../../live/provider";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { editorFor, registerEditor } from "./editors";
import { NEW_KINDS } from "./editors/index";
import { fitCount, toolWidths } from "./editors/shared/Toolbar";
import { freeName, uploadNew } from "./editors/shared/files";
import { fileRooms, OMZ_MAP, roomIdOf, setFileSocket } from "./editors/shared/room";
import { FakeRelay, serveRooms } from "./editors/shared/testing";
import type { OfficeEditorProps } from "./editors/shared/types";
import { formatBytes } from "./format";
import DrivePage from "./index";
import { DriveMock, ME_ID } from "./mock";
import { paths } from "./routes";
import type { DriveItem } from "./types";
import { UploadQueue } from "./upload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADMIN = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const VIEWER = { ...ADMIN, roles: ["member"], permissions: ["drive:read"] };
const SAM = { id: "0193a8c4-0000-7000-8000-000000000002", name: "Sam Rivera", email: "sam@example.org" };

/** The Drive mock with the live routes, the server's If-Match rule on `files_replace`, and a clock that moves. */
class IfMatchMock extends DriveMock {
  readonly puts: { id: string; ifMatch: string | null }[] = [];
  readonly saves: { id: string; bytes: number }[] = [];
  /** The server refuses to list versions (a Can edit share on a server that answered 403 there). */
  denyVersions = false;

  override async handle(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array) {
    if (this.denyVersions && method === "GET" && /\/versions(\?|$)/.test(url)) {
      return { status: 403, body: { error: { code: "drive_denied", message: "you cannot change this item", hint: "Ask its owner for edit access." } } };
    }
    if (method === "POST" && url.includes("/live/save")) {
      const id = decodeURIComponent(/items\/([^/?]+)/.exec(url)?.[1] ?? "");
      this.saves.push({ id, bytes: body?.length ?? 0 });
    }
    const live = await rooms?.(method, url);
    if (live) return live;
    const put = method === "PUT" ? /\/api\/v1\/drive\/items\/([^/?]+)\/content/.exec(url) : null;
    if (put?.[1]) {
      const id = decodeURIComponent(put[1]);
      const ifMatch = headers["If-Match"] ?? headers["if-match"] ?? null;
      this.puts.push({ id, ifMatch });
      const now = await super.handle("GET", `/api/v1/drive/items/${encodeURIComponent(id)}`);
      const etag = (now.body as DriveItem | undefined)?.etag;
      if (ifMatch && etag && ifMatch !== etag) return { status: 412, body: { error: { code: "drive_changed", message: "The file changed since it was read.", hint: "Read it again." } } };
    }
    return super.handle(method, url, headers, body);
  }
}

let mock: IfMatchMock;
let relay: FakeRelay;
let rooms: ReturnType<typeof serveRooms> | null = null;
let root: Root | null = null;
let clock = Date.parse("2026-12-20T12:00:00Z");
const removals: (() => void)[] = [];

function phone(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes("max-width: 640px"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

/** A stand-in editor: the file's text in the room's `fake` text, filled from the bytes, exported as it is now. */
function FakeEditor(props: OfficeEditorProps & { kind: string }) {
  const { doc, bytes, seeder, seeded, readOnly, setApi, setToolbar, onChange, kind } = props;
  const text = doc.getText("fake");
  const [value, setValue] = useState(text.toString());
  // The stand-in Word editor keeps comments inside its file, like a .docx: the frame's Comments opens those.
  const [ownComments, setOwnComments] = useState(false);
  useEffect(() => {
    if (seeder && text.length === 0) {
      doc.transact(() => text.insert(0, new TextDecoder().decode(bytes)));
      seeded();
    }
    const read = () => setValue(text.toString());
    read();
    text.observe(read);
    setApi({ exportFile: async () => new Blob([text.toString()], { type: "text/plain" }) });
    return () => {
      text.unobserve(read);
      setApi(null);
    };
  }, [doc, text, bytes, seeder, seeded, setApi]);
  useEffect(() => {
    setToolbar([
      { id: "bold", label: "Bold", icon: "pencil", group: "format", run: () => undefined, disabled: readOnly },
      { id: "zoom", label: "Zoom", group: "view", secondary: true, menu: [{ id: "100", label: "100%", active: true, run: () => undefined }] },
      ...(kind === "docx"
        ? [{ id: "comments", label: "Comments (2)", icon: "chat" as const, role: "comments" as const, active: ownComments, run: () => setOwnComments((was) => !was) }]
        : []),
    ]);
  }, [setToolbar, readOnly, kind, ownComments]);
  return (
    <textarea
      data-fake-editor={kind}
      data-bytes={new TextDecoder().decode(bytes)}
      data-seeder={String(seeder)}
      data-own-comments={String(ownComments)}
      aria-label="Fake editor"
      readOnly={readOnly}
      value={value}
      onChange={(event) => {
        const next = event.target.value;
        doc.transact(() => {
          text.delete(0, text.length);
          text.insert(0, next);
        });
        onChange();
      }}
    />
  );
}

const fake = (kind: string) => lazy(async () => ({ default: (props: OfficeEditorProps) => <FakeEditor {...props} kind={kind} /> }));

beforeEach(() => {
  clock = Date.parse("2026-12-20T12:00:00Z");
  mock = new IfMatchMock({ now: () => (clock += 1000) });
  useTransport(mock.transport());
  relay = new FakeRelay();
  rooms = serveRooms(mock, relay);
  setFileSocket(relay.socket);
  phone(false);
  sessionStorage.clear();
  localStorage.clear();
  if (typeof HTMLDialogElement !== "undefined") {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  // A leaving save finishes against this test's server.
  await new Promise((resolve) => setTimeout(resolve, 50));
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  while (removals.length) removals.pop()?.();
  relay.destroy();
});

/** Fake editors for the four types, registered after the real ones so they win. */
function fakeEditors() {
  removals.push(
    registerEditor({ id: "fake-docx", name: "Document", types: [".docx", NEW_KINDS[0]?.mime ?? ""], edits: true, component: fake("docx") }),
    registerEditor({ id: "fake-xlsx", name: "Spreadsheet", types: [".xlsx", ".csv", NEW_KINDS[1]?.mime ?? ""], edits: true, component: fake("xlsx") }),
    registerEditor({ id: "fake-pptx", name: "Presentation", types: [".pptx", NEW_KINDS[2]?.mime ?? ""], edits: true, component: fake("pptx") }),
    registerEditor({ id: "fake-pdf", name: "PDF", types: [".pdf", "application/pdf"], edits: true, component: fake("pdf") }),
  );
}

async function render(path: string, me = ADMIN): Promise<HTMLElement> {
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={async () => undefined}>
            <DrivePage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 3000)}`);
    await wait(20);
  }
}

const byText = (selector: string, text: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>(selector)].find((element) => (typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? ""))) ?? null;
const button = (text: string | RegExp, scope: ParentNode = document) => byText("button", text, scope);
const labelled = (label: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`);
const rowOf = (name: string) => byText("tr", new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
const stored = (name: string) => [...mock.items.values()].find((item) => item.name === name);
const status = () => document.querySelector(".dfr-bar .dfr-status")?.textContent ?? "";
const editorArea = () => document.querySelector<HTMLTextAreaElement>("[data-fake-editor]");

async function click(element: Element | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => (element as HTMLElement).click());
  await wait(10);
}

async function typeInto(field: HTMLTextAreaElement | null, value: string) {
  if (!field) throw new Error("no field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(10);
}

async function menuEntry(menuLabel: string, entry: string) {
  await click(await until(() => labelled(menuLabel), menuLabel));
  await click(await until(() => byText("[role=menuitem]", entry), `menu entry ${entry}`));
}

/** Opens `name` from the list and waits for its editor, filled from the file. */
async function openFromList(name: string, me = ADMIN) {
  await render("/drive", me);
  await click(await until(() => rowOf(name), `row ${name}`));
  await until(() => document.querySelector(".dfr"), "the editor frame");
  return until(() => editorArea(), "the editor");
}

describe("which files open in an editor", () => {
  it("finds the four editors by type, and none for folders or other files", () => {
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    expect(editorFor({ kind: "file", name: "a.docx", mime_type: null })?.id).toBe("docx");
    expect(editorFor({ kind: "file", name: "a.bin", mime_type: docx })?.id).toBe("docx");
    expect(editorFor({ kind: "file", name: "a.xlsx", mime_type: null })?.id).toBe("xlsx");
    expect(editorFor({ kind: "file", name: "a.csv", mime_type: "text/csv" })?.id).toBe("xlsx");
    expect(editorFor({ kind: "file", name: "a.pptx", mime_type: null })?.id).toBe("pptx");
    expect(editorFor({ kind: "file", name: "a.pdf", mime_type: "application/pdf" })?.id).toBe("pdf");
    expect(editorFor({ kind: "folder", name: "a.docx", mime_type: null })).toBeNull();
    expect(editorFor({ kind: "file", name: "notes.md", mime_type: "text/markdown" })).toBeNull();
    expect(editorFor({ kind: "file", name: "a.zip", mime_type: null })).toBeNull();
    expect(NEW_KINDS.map((kind) => kind.name)).toEqual(["Untitled document.docx", "Untitled spreadsheet.xlsx", "Untitled presentation.pptx"]);
  });

  it("opens each type straight into its editor from the list, filled from the file", async () => {
    fakeEditors();
    for (const [name, kind] of [
      ["Proposal draft.docx", "docx"],
      ["Budget 2027.xlsx", "xlsx"],
      ["Quarterly review.pptx", "pptx"],
      ["Floor plan.pdf", "pdf"],
    ] as const) {
      const area = await openFromList(name);
      expect(area.dataset.fakeEditor).toBe(kind);
      await until(() => area.value.length > 0, `${name} filled`);
      expect(document.querySelector(".dfr-name")?.textContent).toBe(name);
      expect(document.querySelector(".drive-file__preview")).toBeNull();
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("keeps the preview for files without an editor, and the list for folders", async () => {
    fakeEditors();
    await render("/drive");
    await click(await until(() => rowOf("Meeting notes.md"), "the notes"));
    await until(() => document.querySelector(".drive-file__preview"), "the preview");
    expect(document.querySelector(".dfr")).toBeNull();
    const photos = stored("Photos");
    await render(paths.item(photos?.id ?? ""));
    await until(() => rowOf("Walk 1.jpg"), "the folder's list");
  });
});

describe("the frame", () => {
  it("says Saving, then Saved once the room stored the change, and Offline when the network goes", async () => {
    fakeEditors();
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the seeded text");
    relay.holdStores = true;
    await typeInto(area, "doc and more");
    await until(() => status() === "Saving", "Saving");
    act(() => relay.release());
    await until(() => status() === "Saved", "Saved");
    relay.offline = true;
    act(() => relay.drop());
    await typeInto(editorArea(), "typed offline");
    await until(() => /Offline|Not saved|Saving/.test(status()), "offline", 8000);
    relay.offline = false;
    await act(async () => fileRooms.nudge());
    await until(() => status() === "Saved", "Saved after reconnecting", 15_000);
    const room = relay.rooms.get(roomIdOf(stored("Proposal draft.docx")?.id ?? ""));
    expect(room?.doc.getText("fake").toString()).toBe("typed offline");
  });

  it("shows who else is here, with their edits", async () => {
    fakeEditors();
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the seeded text");
    const id = stored("Proposal draft.docx")?.id ?? "";
    const peerDoc = new Y.Doc();
    const peer = new LiveProvider(roomIdOf(id), peerDoc, { connect: relay.socket });
    peer.awareness.setLocalStateField("user", { id: SAM.id, name: SAM.name, email: SAM.email, mode: "editing", color: "#2b8a3e" });
    act(() => peer.connect());
    await until(() => document.querySelector(".dfr-faces")?.getAttribute("aria-label") === "Here now: Sam Rivera · editing", "Sam's face");
    await until(() => peerDoc.getText("fake").toString() === "doc", "the peer synced");
    act(() => peerDoc.getText("fake").insert(3, " from Sam"));
    await until(() => editorArea()?.value === "doc from Sam", "Sam's edit");
    act(() => peer.destroy());
    await until(() => !document.querySelector(".dfr-faces"), "Sam gone");
  });

  it("gives a viewer a View badge and no edit actions", async () => {
    fakeEditors();
    const id = stored("Proposal draft.docx")?.id ?? "";
    // Someone who may edit filled the room before.
    relay.room(roomIdOf(id)).doc.getText("fake").insert(0, "doc");
    relay.room(roomIdOf(id)).doc.getMap(OMZ_MAP).set("seeded", true);
    await render(paths.item(id), VIEWER);
    const area = await until(() => editorArea(), "the editor");
    await until(() => byText(".ui-badge", "View"), "the View badge");
    expect(area.readOnly).toBe(true);
    await click(labelled("File menu for Proposal draft.docx"));
    const entries = [...document.querySelectorAll("[role=menuitem]")].map((one) => one.textContent?.trim());
    expect(entries).toContain("Download");
    expect(entries).toContain("Version history");
    expect(entries).not.toContain("Save version now");
    expect(entries).not.toContain("Rename…");
    expect(entries).not.toContain("Move to trash");
    expect(button("Share")).toBeNull();
  });

  it("opens the file's comments beside it and the share dialog", async () => {
    fakeEditors();
    await openFromList("Budget 2027.xlsx");
    await click(labelled("Comments"));
    const side = await until(() => document.querySelector("aside.dfr-side"), "the comments");
    expect(side.querySelector("h3")?.textContent).toBe("Comments");
    await until(() => side.querySelector("textarea, [contenteditable], input"), "the composer");
    await click(button("Share"));
    await until(() => document.querySelector("dialog[open]")?.textContent?.includes("Share Budget 2027.xlsx"), "the share dialog");
  });

  it("opens a document's own comments from Comments, with their count, and the file's comments from the File menu", async () => {
    fakeEditors();
    const area = await openFromList("Proposal draft.docx");
    const own = await until(() => labelled("Comments (2)"), "the document's Comments");
    expect(document.querySelector(".dfr-comments__count")?.textContent).toBe("2");
    // The editor's comments action is the frame's Comments button, not one of the editor's tools.
    expect(document.querySelectorAll('[aria-label="Comments (2)"]').length).toBe(1);
    await click(own);
    await until(() => area.dataset.ownComments === "true", "the document's comments shown");
    expect(own.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("aside.dfr-side")).toBeNull();
    await menuEntry("File menu for Proposal draft.docx", "File comments");
    const side = await until(() => document.querySelector("aside.dfr-side"), "the file comments");
    expect(side.querySelector("h3")?.textContent).toBe("File comments");
  });

  it("puts the editor's tools in the bar, the phone's secondary ones under More", async () => {
    fakeEditors();
    phone(true);
    await openFromList("Proposal draft.docx");
    await until(() => labelled("Bold"), "the Bold tool");
    expect(labelled("Zoom: 100%")).toBeNull();
    await click(labelled("More tools"));
    await until(() => byText("[role=menuitem]", "100%"), "the zoom choice under More");
    expect(fitCount([40, 40, 40], 200)).toBe(3);
    expect(fitCount([40, 40, 40, 40, 40], 150)).toBe(2);
    // A phone's secondary tools keep More on screen even when every other tool would fit.
    expect(fitCount([40, 40, 40], 130)).toBe(3);
    expect(fitCount([40, 40, 40], 130, 2, true)).toBe(2);
  });

  it("counts the gaps and the separators' margins, so the tools never run under the faces beside them", () => {
    // Three 40 px tools in two groups: gap 2, each separator 1 px wide with 4 px margins on both sides.
    const row = [
      { left: 100, width: 40, sep: false },
      { left: 146, width: 1, sep: true },
      { left: 153, width: 40, sep: false },
      { left: 199, width: 1, sep: true },
      { left: 206, width: 40, sep: false },
    ];
    const widths = toolWidths(row);
    // They add up to the row's true length, 146 px, margins included.
    expect(widths.reduce((sum, one) => sum + one, 0) + 2 * (widths.length - 1)).toBe(146);
    expect(fitCount(widths, 146)).toBe(3);
    // Six pixels short: the last tool goes under More instead of past the edge.
    expect(fitCount(widths, 140)).toBe(2);
    expect(toolWidths([])).toEqual([]);
  });
});

/** Version history's Current row. */
const current = () => document.querySelector(".drive-version")?.textContent ?? "";

describe("Version history while the file is open", () => {
  it("follows the server's saves: the Current row and the list change without a reload", async () => {
    fakeEditors();
    relay.idleMs = 150;
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the room filled");
    await menuEntry("File menu for Proposal draft.docx", "Version history");
    await until(() => current().includes(formatBytes(182_400)), "the Current row at opening");
    expect(document.querySelectorAll(".drive-version").length).toBe(1);
    const text = "doc, saved by the server after a quiet spell";
    await typeInto(editorArea(), text);
    await until(() => new TextDecoder().decode(stored("Proposal draft.docx")?.content) === text, "the server's own save", 4000);
    await until(() => current().includes(formatBytes(text.length)), "the Current row after the save");
    await until(() => document.querySelectorAll(".drive-version").length === 2, "the earlier version in the list");
    expect(mock.saves.length).toBe(0);
  });

  it("reads the file again when it opens", async () => {
    fakeEditors();
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the room filled");
    // The file moved on since the editor read it, and the room did not say so.
    const file = stored("Proposal draft.docx");
    if (!file) throw new Error("no file");
    file.size = 4_600;
    file.modified_at = new Date(clock + 60_000).toISOString();
    await menuEntry("File menu for Proposal draft.docx", "Version history");
    await until(() => current().includes(formatBytes(4_600)), "the Current row as the file is now");
  });

  it("says plainly when the server will not list versions, and still shows the Current row", async () => {
    fakeEditors();
    mock.denyVersions = true;
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the room filled");
    const file = stored("Proposal draft.docx");
    if (!file) throw new Error("no file");
    file.size = 4_600;
    file.modified_at = new Date(clock + 60_000).toISOString();
    await menuEntry("File menu for Proposal draft.docx", "Version history");
    await until(() => document.querySelector("[data-versions-denied]"), "the plain line");
    await until(() => current().includes(formatBytes(4_600)), "the Current row");
    expect(document.querySelectorAll(".drive-version").length).toBe(1);
    expect(document.querySelector(".ui-drawer [role=alert], dialog [role=alert]")).toBeNull();
  });
});

describe("filling the room and saving it into the file", () => {
  it("the elected editor fills a new room from the file and says so; every editor gets the file's content", async () => {
    fakeEditors();
    const area = await openFromList("Quarterly review.pptx");
    await until(() => area.value.length > 0, "the room filled");
    expect(area.dataset.seeder).toBe("true");
    const room = relay.rooms.get(roomIdOf(stored("Quarterly review.pptx")?.id ?? ""));
    expect(room?.doc.getText("fake").toString()).toBe(area.dataset.bytes);
    expect(room?.doc.getMap(OMZ_MAP).get("seeded")).toBe(true);
    // Filled: the server elects nobody any more.
    await until(() => room?.doc.getMap(OMZ_MAP).get("leader") === null, "no leader");
  });

  it("waits while another editor is elected, then opens with what it filled", async () => {
    fakeEditors();
    const id = stored("Proposal draft.docx")?.id ?? "";
    // Sam is in the room first, with the lowest presence id: the server elects him.
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 1;
    const peer = new LiveProvider(roomIdOf(id), peerDoc, { connect: relay.socket });
    peer.awareness.setLocalStateField("user", { id: SAM.id, name: SAM.name, email: SAM.email, mode: "editing", color: "#2b8a3e" });
    act(() => peer.connect());
    await until(() => relay.room(roomIdOf(id)).doc.getMap(OMZ_MAP).get("leader") === 1, "Sam elected");
    await render(paths.item(id));
    await until(() => labelled("Waiting for the file to open"), "waiting");
    expect(editorArea()).toBeNull();
    act(() => peerDoc.transact(() => (peerDoc.getText("fake").insert(0, "filled by Sam"), peerDoc.getMap(OMZ_MAP).set("seeded", true))));
    const area = await until(() => editorArea(), "the editor");
    await until(() => area.value === "filled by Sam", "Sam's content");
    // It is not the one that fills, and it still has the file (slides take masters and themes from it).
    expect(area.dataset.seeder).toBe("false");
    expect(area.dataset.bytes).toBe("doc");
    act(() => peer.destroy());
  });

  it("leaves saving to the server: Save version now asks for a version and sends nothing; a quiet spell saves too", async () => {
    fakeEditors();
    relay.idleMs = 150;
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the room filled");
    await typeInto(area, "doc, edited");
    await menuEntry("File menu for Proposal draft.docx", "Save version now");
    await until(() => byText(".ui-toast, [role=status]", /Version saved/), "Version saved");
    expect(new TextDecoder().decode(stored("Proposal draft.docx")?.content)).toBe("doc, edited");
    expect(mock.saves).toEqual([{ id: stored("Proposal draft.docx")?.id, bytes: 0 }]);
    const file = stored("Proposal draft.docx");
    const room = relay.rooms.get(roomIdOf(file?.id ?? ""));
    expect(room?.doc.getMap(OMZ_MAP).get("etag")).toBe(`"${file?.id}-${file?.modified_at}"`);
    expect(room?.doc.getMap(OMZ_MAP).get("dirty")).toBe(false);
    await typeInto(editorArea(), "doc, edited twice");
    await until(() => new TextDecoder().decode(stored("Proposal draft.docx")?.content) === "doc, edited twice", "the server's own save", 4000);
    expect(mock.saves.length).toBe(1);
  });

  it("keeps both when the file changed outside: the edits become a copy, one line names it, the room starts over", async () => {
    fakeEditors();
    const area = await openFromList("Proposal draft.docx");
    await until(() => area.value === "doc", "the room filled");
    await typeInto(area, "doc with my edits");
    // Someone changes the file outside the room, and the server hears of it.
    const file = stored("Proposal draft.docx");
    if (!file) throw new Error("no file");
    file.content = new TextEncoder().encode("changed outside");
    file.modified_at = new Date((clock += 1000)).toISOString();
    const epoch = relay.rooms.get(roomIdOf(file.id))?.epoch.id;
    await act(() => relay.changedOutside(roomIdOf(file.id)));
    const copy = await until(() => stored("Proposal draft (Robin's copy).docx"), "the copy", 8000);
    expect(new TextDecoder().decode(copy.content)).toBe("doc with my edits");
    expect(new TextDecoder().decode(file.content)).toBe("changed outside");
    await until(() => editorArea()?.value === "changed outside", "the room filled again from the file", 15_000);
    expect(relay.rooms.get(roomIdOf(file.id))?.epoch.id).not.toBe(epoch);
    const line = await until(() => document.querySelector(".dfr-notice"), "the line");
    expect(line.textContent).toBe("This file changed elsewhere. Your edits are in Proposal draft (Robin's copy).docx.");
    expect(line.querySelector("a")?.getAttribute("href")).toBe(paths.item(copy.id));
    await click(labelled("Dismiss", line));
    expect(document.querySelector(".dfr-notice")).toBeNull();
  });

  it("leaves rooms the server fills to the server: nobody is elected to fill them", async () => {
    fakeEditors();
    relay = new FakeRelay(() => ({ kind: "xlsx", serverFills: true }));
    rooms = serveRooms(mock, relay);
    setFileSocket(relay.socket);
    const id = stored("Budget 2027.xlsx")?.id ?? "";
    // The server filled the room.
    relay.room(roomIdOf(id)).doc.getText("fake").insert(0, "the server's workbook");
    const area = await openFromList("Budget 2027.xlsx");
    await until(() => area.value === "the server's workbook", "the server's content");
    expect(area.dataset.seeder).toBe("false");
    expect(relay.room(roomIdOf(id)).doc.getMap(OMZ_MAP).get("leader")).toBeNull();
  });

  it("numbers a new file once when the server says its name is taken", async () => {
    const queue = new UploadQueue();
    const folder = { driveId: mock.personal, parentId: mock.rootOf(mock.personal) };
    const made = await uploadNew(queue, new Blob(["x"], { type: "text/plain" }), "Meeting notes.md", folder);
    expect(made.name).toBe("Meeting notes (2).md");
    expect(queue.snapshot().map((task) => task.name)).toEqual(["Meeting notes (2).md"]);
  });

  it("names new files", () => {
    expect(freeName("Untitled document.docx", ["untitled document.docx", "Untitled document (2).docx"])).toBe("Untitled document (3).docx");
  });
});

describe("the New menu", () => {
  it("makes a blank document, spreadsheet and presentation, numbered, and opens each in its editor", async () => {
    fakeEditors();
    for (const [label, name] of [
      ["Document", "Untitled document.docx"],
      ["Spreadsheet", "Untitled spreadsheet.xlsx"],
      ["Presentation", "Untitled presentation.pptx"],
      ["Document", "Untitled document (2).docx"],
    ] as const) {
      await render("/drive");
      await click(await until(() => button("New"), "New"));
      await click(await until(() => byText("[role=menuitem]", label), label));
      await until(() => document.querySelector(".dfr-name")?.textContent === name, `${name} open`, 8000);
      const made = stored(name);
      expect(made?.parent_id).toBe(mock.rootOf(mock.personal));
      expect(made?.content[0]).toBe(0x50);
      expect(made?.content[1]).toBe(0x4b);
      await until(() => editorArea(), "its editor");
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("has the same kinds in the phone's New sheet", async () => {
    fakeEditors();
    phone(true);
    await render("/drive");
    await click(await until(() => button("New"), "New"));
    const sheet = await until(() => document.querySelector("dialog.ui-sheet[open]"), "the sheet");
    expect([...sheet.querySelectorAll(".drive-sheet__item")].map((one) => one.textContent)).toEqual(["Upload files", "New folder", "Document", "Spreadsheet", "Presentation"]);
    await click(byText(".drive-sheet__item", "Spreadsheet", sheet));
    await until(() => document.querySelector(".dfr-name")?.textContent === "Untitled spreadsheet.xlsx", "the spreadsheet open", 8000);
  });
});
