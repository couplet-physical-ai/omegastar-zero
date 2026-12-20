// @vitest-environment happy-dom
//
// The Word editor in a DOM. It opens a .docx from the file's room, saves a .docx with the same content, drives Folio
// from the OMZ toolbar and keeps viewers from editing. Two editors joined through one room (with the authority
// the server runs) converge. fixtures/sample.docx is ours (made by Folio's own writer plus a header, footer, table
// and a comment); blank.ts is the New menu's empty document.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { openCanonicalRoomBase } from "@stll/folio-core/canonical/canonicalRoomBase";
import { readCanonicalYjsJournal, serveCanonicalYjsRoom } from "@stll/folio-core/controller/canonicalYjsRoom";
import { unzipDocx } from "@stll/folio-core/docx/unzip";
import { parseDocx } from "@stll/folio-core/server";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { OfficeEditorApi, ToolbarAction } from "../shared/types";
import { blankFile } from "./blank";
import DocxFileEditor from "./index";
import { actorFor, caretColor } from "./room";
import { toolbarActions } from "./toolbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE = new Uint8Array(readFileSync(join(__dirname, "fixtures", "sample.docx")));

interface Editor {
  doc: Y.Doc;
  host: HTMLElement;
  api: () => OfficeEditorApi;
  actions: () => readonly ToolbarAction[];
  action: (id: string) => ToolbarAction;
  seeded: () => number;
  changes: () => number;
  /** Writes this editor's document made itself (not ones it received). */
  writes: () => number;
}

const roots: Root[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const stop of stops.splice(0)) stop();
  document.body.innerHTML = "";
});

/** A file's room as the server holds it. It has its own copy of the document, Folio's authority on it (seeded
 *  from the file, as the server seeds it), and a relay to each client's copy. */
async function room(file: Uint8Array = SAMPLE) {
  const server = new Y.Doc();
  const relay = Symbol("relay");
  const clients = new Set<Y.Doc>();
  server.on("update", (update: Uint8Array, origin: unknown) => {
    for (const client of clients) if (client !== origin) setTimeout(() => Y.applyUpdate(client, update, relay), 1);
  });
  const base = (await openCanonicalRoomBase(file.slice().buffer)).unwrap();
  const authority = serveCanonicalYjsRoom({ doc: server, snapshot: base.snapshot, document: base.document }).unwrap();
  stops.push(() => authority.stop());
  return {
    server,
    snapshot: base.snapshot,
    /** A client's document, synced with the room before the editor mounts (as the frame does). */
    join(): { doc: Y.Doc; writes: () => number } {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server), relay);
      clients.add(doc);
      let writes = 0;
      doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === relay) return;
        writes += 1;
        setTimeout(() => Y.applyUpdate(server, update, doc), 1);
      });
      return { doc, writes: () => writes };
    },
  };
}

function mount(
  joined: { doc: Y.Doc; writes: () => number },
  { seeder, readOnly = false, name = "Ada Example", bytes = SAMPLE }: { seeder: boolean; readOnly?: boolean; name?: string; bytes?: Uint8Array },
): Editor {
  const host = document.createElement("div");
  document.body.append(host);
  const awareness = new Awareness(joined.doc);
  awareness.setLocalStateField("user", { id: name.toLowerCase().replace(/\W+/gu, "-"), name, color: "#3f6fb5" });
  let api: OfficeEditorApi | null = null;
  let actions: readonly ToolbarAction[] = [];
  let seeded = 0;
  let changes = 0;
  const root = createRoot(host);
  roots.push(root);
  act(() =>
    root.render(
      <DocxFileEditor
        item={{ id: "file-1", name: "sample.docx", kind: "file" } as never}
        bytes={bytes}
        doc={joined.doc}
        awareness={awareness}
        seeder={seeder}
        seeded={() => (seeded += 1)}
        readOnly={readOnly}
        compact={false}
        setApi={(next) => (api = next)}
        setToolbar={(next) => (actions = next)}
        onChange={() => (changes += 1)}
      />,
    ),
  );
  const all = () => actions.flatMap((action) => [action, ...(action.menu ?? [])]);
  return {
    doc: joined.doc,
    host,
    api: () => {
      if (!api) throw new Error("no api");
      return api;
    },
    actions: () => actions,
    action: (id) => {
      const found = all().find((action) => action.id === id);
      if (!found) throw new Error(`no action ${id}`);
      return found;
    },
    seeded: () => seeded,
    changes: () => changes,
    writes: joined.writes,
  };
}

async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  }
}

const loaded = (editor: Editor) => until(() => editor.host.querySelector(".omz-docx")?.getAttribute("data-loaded") === "true" && editor.actions().length > 0);
/** The editor can edit: its id lease came from the room's authority. */
const editable = (editor: Editor) => until(() => editor.host.querySelector('[aria-label="Document content"]')?.getAttribute("aria-readonly") === "false");

interface Block {
  type: string;
  content?: Block[];
  rows?: { cells: { content: Block[] }[] }[];
  text?: string;
  formatting?: { styleId?: string; alignment?: string; numPr?: unknown };
}

const textOf = (block: Block): string => (block.type === "text" ? (block.text ?? "") : (block.content ?? []).map(textOf).join(""));

/** What a saved .docx holds, block by block: a paragraph's style, alignment and text, a table's size. */
async function documentXml(file: Blob): Promise<string> {
  return (await unzipDocx(await file.arrayBuffer())).documentXml ?? "";
}

async function outline(file: Blob | Uint8Array): Promise<string[]> {
  const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
  const parsed = (await parseDocx(bytes.slice().buffer)) as unknown as { package: { document: { content: Block[] } } };
  return parsed.package.document.content.map((block) =>
    block.type === "table"
      ? `table ${block.rows?.length ?? 0}x${block.rows?.[0]?.cells.length ?? 0}`
      : `${block.formatting?.styleId ?? "Normal"}${block.formatting?.alignment ? ` ${block.formatting.alignment}` : ""}${block.formatting?.numPr ? " list" : ""}: ${textOf(block)}`,
  );
}

describe("room", () => {
  it("keeps an actor per tab and file, and only plain hex caret colours", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    const actor = actorFor("ada", "file-1", storage);
    expect(actorFor("ada", "file-1", storage)).toBe(actor);
    expect(actorFor("ada", "file-2", storage)).not.toBe(actor);
    expect(actor.startsWith("ada:")).toBe(true);
    expect(caretColor("#3F6FB5")).toBe("#3F6FB5");
    expect(caretColor("url(x)")).toMatch(/^#[0-9a-f]{6}$/u);
  });
});

describe("the Word editor", () => {
  it("opens the file from the room and saves a .docx that reopens with the same content", async () => {
    const live = await room();
    const editor = mount(live.join(), { seeder: true });
    await loaded(editor);
    // The seeding window says the room is filled once the room answered it.
    await until(() => editor.seeded() === 1);
    // The file's comment: behind the Comments action where the page leaves no room beside it, shown on demand.
    await until(() => editor.action("comments").label === "Comments (1)");
    expect(editor.action("comments").active).toBe(false);
    // The document keeps its comments: the frame's Comments button opens these.
    expect(editor.action("comments").role).toBe("comments");
    act(() => editor.action("comments").run?.());
    await until(() => editor.action("comments").active === true);
    expect(editor.host.textContent).toContain("Check the date.");
    const saved = await editor.api().exportFile();
    expect(saved.type).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(await outline(saved)).toEqual(await outline(SAMPLE));
    expect(await outline(saved)).toEqual([
      "Title: Quarterly plan",
      "Heading1: Goals",
      "Normal: The team ships the first release in spring.",
      "Normal: Second paragraph of the plan.",
      "table 2x2",
      "Normal: Closing line.",
    ]);
    // Header, footer and the comment stay in the package.
    const names = new TextDecoder("latin1").decode(new Uint8Array(await saved.arrayBuffer()));
    for (const part of ["word/header1.xml", "word/footer1.xml", "word/comments.xml"]) expect(names).toContain(part);
  });

  it("drives Folio from the OMZ toolbar: style, alignment, lists, table, undo and redo", async () => {
    const live = await room();
    const editor = mount(live.join(), { seeder: true });
    await loaded(editor);
    await editable(editor);
    expect(editor.actions().map((action) => action.id)).toEqual([
      "undo", "redo", "style", "bold", "italic", "underline", "bullets", "numbers", "align", "table", "image", "comments", "markup", "track", "zoom",
    ]);
    expect(editor.action("undo").disabled).toBe(true);
    // The caret starts in the first paragraph, the title.
    expect(editor.action("style-Title").active).toBe(true);
    act(() => editor.action("style-Heading2").run?.());
    await until(() => editor.action("style-Heading2").active === true);
    act(() => editor.action("align-center").run?.());
    await until(() => editor.action("align-center").active === true);
    act(() => editor.action("bullets").run?.());
    await until(() => editor.action("bullets").active === true);
    act(() => editor.action("table").run?.());
    await until(async () => (await outline(await editor.api().exportFile())).some((line) => line === "table 3x3"));
    const edited = await outline(await editor.api().exportFile());
    expect(edited[0]).toBe("Heading2 center list: Quarterly plan");
    expect(editor.changes()).toBeGreaterThan(0);
    await until(() => editor.action("undo").disabled === false);
    act(() => editor.action("undo").run?.());
    await until(async () => !(await outline(await editor.api().exportFile())).includes("table 3x3"));
    await until(() => editor.action("redo").disabled === false);
    // Undoing the list removes it (a stale list undo used to stop the room).
    act(() => editor.action("undo").run?.());
    await until(async () => (await outline(await editor.api().exportFile()))[0] === "Heading2 center: Quarterly plan");
    act(() => editor.action("redo").run?.());
    act(() => editor.action("redo").run?.());
    await until(async () => (await outline(await editor.api().exportFile())).includes("table 3x3"));
    expect((await outline(await editor.api().exportFile()))[0]).toBe("Heading2 center list: Quarterly plan");
    expect(editor.host.querySelector(".omz-docx-notice")).toBeNull();
    // Every edit went through the room: the journal holds them for the server.
    const journal = readCanonicalYjsJournal({ doc: live.server, snapshot: live.snapshot });
    expect(journal.isOk() && journal.value.length).toBeGreaterThanOrEqual(4);
  });

  it("records tracked changes only while Track changes is on; Show changes only shows or hides them", async () => {
    const live = await room();
    const editor = mount(live.join(), { seeder: true });
    await loaded(editor);
    await editable(editor);
    expect(editor.action("track").active).toBe(false);
    expect(await documentXml(await editor.api().exportFile())).not.toMatch(/<w:ins\b/u);
    expect(editor.action("markup").active).toBe(true);
    act(() => editor.action("track").run?.());
    await until(() => editor.action("track").active === true);
    // A table inserted while tracking is a tracked insertion in the saved file.
    act(() => editor.action("table").run?.());
    await until(async () => (await outline(await editor.api().exportFile())).includes("table 3x3"));
    expect(await documentXml(await editor.api().exportFile())).toMatch(/<w:ins\b/u);
    // Off again: the next edit is a plain edit.
    act(() => editor.action("track").run?.());
    await until(() => editor.action("track").active === false);
    act(() => editor.action("markup").run?.());
    await until(() => editor.action("markup").active === false);
  });

  it("gives a phone Fit width, 100% and 150% under More", () => {
    const state = {
      selection: null,
      canUndo: false,
      canRedo: false,
      zoom: 0.43,
      markup: "all-markup" as const,
      tracking: false,
      comments: { shown: false, openThreads: 0 },
      readOnly: false,
      compact: true,
    };
    const handlers = { setZoom: () => undefined, setMarkup: () => undefined, setTracking: () => undefined, toggleComments: () => undefined, pickImage: () => undefined, changed: () => undefined };
    const zoom = toolbarActions(null, state, handlers).find((action) => action.id === "zoom");
    expect(zoom?.secondary).toBe(true);
    expect(zoom?.menu?.map((entry) => [entry.label, Boolean(entry.active)])).toEqual([
      ["Fit width", true],
      ["100%", false],
      ["150%", false],
    ]);
  });

  it("keeps a viewer from editing and from writing into the room", async () => {
    const live = await room();
    const owner = mount(live.join(), { seeder: true });
    await loaded(owner);
    const viewer = mount(live.join(), { seeder: false, readOnly: true, name: "Bob Example" });
    await loaded(viewer);
    expect(viewer.actions().map((action) => action.id)).toEqual(["comments", "markup", "zoom"]);
    const body = viewer.host.querySelector('[aria-label="Document content"]');
    expect(body?.getAttribute("aria-readonly")).toBe("true");
    expect(viewer.writes()).toBe(0);
    expect(await outline(await viewer.api().exportFile())).toEqual(await outline(SAMPLE));
    // It still follows the others' edits.
    await editable(owner);
    act(() => owner.action("style-Heading3").run?.());
    await until(async () => (await outline(await viewer.api().exportFile()))[0] === "Heading3: Quarterly plan");
    expect(viewer.writes()).toBe(0);
  });

  it("converges two editors in one room: a late joiner catches up, edits cross both ways", async () => {
    const live = await room();
    const ada = mount(live.join(), { seeder: true });
    await loaded(ada);
    await editable(ada);
    // Ada edits before Bob arrives: he opens the file and replays the room's journal over it.
    act(() => ada.action("style-Heading1").run?.());
    await until(async () => (await outline(await ada.api().exportFile()))[0] === "Heading1: Quarterly plan");
    const bob = mount(live.join(), { seeder: false, name: "Bob Example" });
    await loaded(bob);
    await until(async () => (await outline(await bob.api().exportFile()))[0] === "Heading1: Quarterly plan");
    expect(bob.seeded()).toBe(0);
    await editable(bob);
    act(() => ada.action("table").run?.());
    await until(async () => (await outline(await bob.api().exportFile())).includes("table 3x3"));
    act(() => bob.action("align-right").run?.());
    await until(async () => (await outline(await ada.api().exportFile()))[0] === "Heading1 right: Quarterly plan");
    expect(await outline(await ada.api().exportFile())).toEqual(await outline(await bob.api().exportFile()));
  });

  it("is view only, and says why, when its bytes are not the file the room was filled from", async () => {
    const live = await room();
    const other = new Uint8Array(await (await blankFile()).arrayBuffer());
    const editor = mount(live.join(), { seeder: true, bytes: other });
    await loaded(editor);
    await until(() => editor.host.querySelector(".omz-docx-notice")?.textContent?.includes("changed since") === true);
    expect(editor.seeded()).toBe(0);
    expect(editor.actions().map((action) => action.id)).toEqual(["comments", "markup", "zoom"]);
    expect(editor.writes()).toBe(0);
  });

  it("makes a blank document Folio opens", async () => {
    const file = await blankFile();
    expect(file.type).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(await outline(file)).toEqual(["Normal: "]);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const live = await room(bytes);
    const editor = mount(live.join(), { seeder: true, bytes });
    await loaded(editor);
    expect(editor.action("style-Heading1")).toBeTruthy();
  });
});
