// @vitest-environment happy-dom
//
// The slides editor: a deck opens and saves with its slides, text and pictures, and the toolbar changes the deck.
// A viewer cannot edit. Two clients on joined Y.Docs converge. The blank file is a valid one-slide deck.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PptxHandler, PresentationBuilder } from "ooxml-core/pptx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import type { OfficeEditorApi, OfficeEditorProps, ToolbarAction } from "../shared/types";
import { blankFile } from "./blank";
import PptxEditor from "./index";
import { SLIDES_KEY } from "./session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A 2x2 PNG, so the deck carries a real picture part. */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNkYPj/n4GBgYGJgYGBAQAfBgMBlwnwvQAAAABJRU5ErkJggg=="),
  (char) => char.charCodeAt(0),
);

/** A three-slide deck of our own: a title, a picture, a table. Built once per file; each test gets its own copy. */
let sample: Promise<Uint8Array> | null = null;
async function sampleDeck(): Promise<Uint8Array> {
  sample ??= buildSampleDeck();
  return (await sample).slice();
}

async function buildSampleDeck(): Promise<Uint8Array> {
  const { handler, data, createSlide } = await PresentationBuilder.create({ creator: "", title: "Sample" });
  data.slides.push(createSlide("Title Slide").addPlaceholder("ctrTitle" as never, "Quarterly plan").addPlaceholder("subTitle" as never, "Example Corp").build());
  data.slides.push(
    createSlide("Blank")
      .addText("Picture slide", { x: 40, y: 20, width: 400, height: 50 })
      .addImage(`data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`, { x: 100, y: 100, width: 200, height: 200 })
      .build(),
  );
  data.slides.push(
    createSlide("Blank")
      .addTable({ rows: [{ cells: [{ text: "Region" }, { text: "Total" }] }, { cells: [{ text: "North" }, { text: "12" }] }] } as never, { x: 40, y: 40, width: 500, height: 120 })
      .build(),
  );
  return handler.save(data.slides);
}

/** A deck of `count` slides; the odd ones carry a title, the even ones only a text box. */
async function longDeck(count: number): Promise<Uint8Array> {
  const { handler, data, createSlide } = await PresentationBuilder.create({ creator: "", title: "Long" });
  for (let number = 1; number <= count; number += 1) {
    const slide = number % 2 === 1 ? createSlide("Title Only").addPlaceholder("title" as never, `Topic ${number}`) : createSlide("Blank").addText(`Notes ${number}`, { x: 40, y: 20, width: 400, height: 50 });
    data.slides.push(slide.build());
  }
  return handler.save(data.slides);
}

async function readDeck(bytes: Uint8Array) {
  const handler = new PptxHandler();
  const data = await handler.load(bytes.slice().buffer);
  const text = data.slides.map((slide) => JSON.stringify(slide.elements));
  return { slides: data.slides.length, text, pictures: data.slides.flatMap((slide) => slide.elements).filter((element) => element.type === "image" || element.type === "picture").length };
}

interface Mounted {
  root: Root;
  host: HTMLElement;
  api: () => OfficeEditorApi | null;
  actions: () => readonly ToolbarAction[];
  changes: () => number;
  seededCalls: () => number;
}

const mounted: Root[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

const ITEM = { id: "file-1", name: "Plan.pptx", kind: "file", mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } as unknown as DriveItem;

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
}

async function mount(props: Partial<OfficeEditorProps> & Pick<OfficeEditorProps, "bytes" | "doc">): Promise<Mounted> {
  const host = document.createElement("div");
  host.style.width = props.compact ? "390px" : "1280px";
  host.style.height = props.compact ? "700px" : "800px";
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  let api: OfficeEditorApi | null = null;
  let actions: readonly ToolbarAction[] = [];
  let changes = 0;
  let seededCalls = 0;
  const awareness = props.awareness ?? new Awareness(props.doc);
  awareness.setLocalStateField("user", { id: "u1", name: "Ada Example", color: "#3f6fb5" });
  await act(async () => {
    root.render(
      <PptxEditor
        item={ITEM}
        awareness={awareness}
        seeder
        seeded={() => {
          seededCalls += 1;
        }}
        readOnly={false}
        compact={false}
        setApi={(next) => {
          api = next;
        }}
        setToolbar={(next) => {
          actions = next;
        }}
        onChange={() => {
          changes += 1;
        }}
        {...props}
      />,
    );
  });
  const result = { root, host, api: () => api, actions: () => actions, changes: () => changes, seededCalls: () => seededCalls };
  await until(() => host.querySelector(".pptx-editor")?.getAttribute("data-ready") === "true" && actions.length > 0);
  return result;
}

const run = async (editor: Mounted, id: string) => {
  const action = editor.actions().find((entry) => entry.id === id);
  if (!action?.run) throw new Error(`no action ${id}`);
  expect(action.disabled ?? false).toBe(false);
  await act(async () => {
    action.run?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

/** The rows of the open slide picker. */
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".pptx-editor__slide")];

const slidesIn = (doc: Y.Doc) => doc.getArray(SLIDES_KEY).length;

describe("slides editor", () => {
  it("opens a deck and saves it with its slides, text and pictures", async () => {
    const bytes = await sampleDeck();
    const before = await readDeck(bytes);
    expect(before.slides).toBe(3);
    const doc = new Y.Doc();
    const editor = await mount({ bytes, doc });
    await until(() => editor.seededCalls() === 1);
    expect(slidesIn(doc)).toBe(3);
    const blob = await editor.api()!.exportFile();
    expect(blob.type).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    const after = await readDeck(new Uint8Array(await blob.arrayBuffer()));
    expect(after.slides).toBe(3);
    expect(after.pictures).toBe(before.pictures);
    expect(after.pictures).toBeGreaterThan(0);
    for (const word of ["Quarterly plan", "Picture slide", "North"]) expect(after.text.join(" ")).toContain(word);
  });

  it("changes the deck from the toolbar and reports each edit", async () => {
    const doc = new Y.Doc();
    const editor = await mount({ bytes: await sampleDeck(), doc });
    const ids = editor.actions().map((action) => action.id);
    expect(ids).toEqual(expect.arrayContaining(["undo", "redo", "prev", "next", "new-slide", "duplicate-slide", "delete-slide", "bold", "italic", "text-box", "image", "present", "zoom"]));
    expect(editor.actions().find((action) => action.id === "prev")?.disabled).toBe(true);

    await run(editor, "new-slide");
    await until(() => slidesIn(doc) === 4);
    await run(editor, "duplicate-slide");
    await until(() => slidesIn(doc) === 5);
    await run(editor, "delete-slide");
    await until(() => slidesIn(doc) === 4);
    expect(editor.changes()).toBeGreaterThan(0);

    await run(editor, "text-box");
    const exported = await readDeck(new Uint8Array(await (await editor.api()!.exportFile()).arrayBuffer()));
    expect(exported.slides).toBe(4);
    expect(exported.text.join(" ")).toContain("Text");

    await until(() => editor.actions().find((action) => action.id === "bold")?.disabled === false);
    await run(editor, "bold");
    await until(() => editor.actions().find((action) => action.id === "bold")?.active === true);
    await run(editor, "italic");
    await until(() => editor.actions().find((action) => action.id === "italic")?.active === true);
  });

  it("only views and presents when read-only", async () => {
    const doc = new Y.Doc();
    const seed = await mount({ bytes: await sampleDeck(), doc });
    await until(() => seed.seededCalls() === 1);
    const viewer = await mount({ bytes: await sampleDeck(), doc, seeder: false, readOnly: true });
    expect(viewer.actions().map((action) => action.id)).toEqual(["prev", "next", "present", "zoom"]);
    const before = Y.encodeStateVector(doc);
    await run(viewer, "next");
    expect(Y.encodeStateVector(doc)).toEqual(before);
    // Presenting swaps the toolbar for the show's own controls, and ending it returns to viewing.
    await run(viewer, "present");
    await until(() => viewer.actions().some((action) => action.id === "end-show"));
    expect(viewer.actions().map((action) => action.id)).toEqual(["prev", "next", "end-show"]);
    await run(viewer, "end-show");
    await until(() => viewer.actions().some((action) => action.id === "present"));
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  it("converges when two clients edit through joined docs", async () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    one.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "two") Y.applyUpdate(two, update, "one");
    });
    two.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "one") Y.applyUpdate(one, update, "two");
    });
    const bytes = await sampleDeck();
    const first = await mount({ bytes, doc: one });
    await until(() => first.seededCalls() === 1);
    const second = await mount({ bytes, doc: two, seeder: false });
    expect(second.seededCalls()).toBe(0);

    await run(second, "new-slide");
    await until(() => slidesIn(one) === 4 && slidesIn(two) === 4);
    await run(first, "text-box");
    const same = () => JSON.stringify(one.getArray(SLIDES_KEY).toJSON()) === JSON.stringify(two.getArray(SLIDES_KEY).toJSON());
    await until(() => same() && JSON.stringify(one.getArray(SLIDES_KEY).toJSON()).includes('"Text"'));

    const a = await readDeck(new Uint8Array(await (await first.api()!.exportFile()).arrayBuffer()));
    const b = await readDeck(new Uint8Array(await (await second.api()!.exportFile()).arrayBuffer()));
    expect(a.slides).toBe(4);
    expect(b.slides).toBe(4);
    expect(b.text).toEqual(a.text);
  });

  it("draws no vendor chrome over the page, also with collaborators present", async () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    one.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "two") Y.applyUpdate(two, update, "one");
    });
    two.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "one") Y.applyUpdate(one, update, "two");
    });
    const a = new Awareness(one);
    const b = new Awareness(two);
    // Relay presence the way the room does.
    a.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      applyAwarenessUpdate(b, encodeAwarenessUpdate(a, [...added, ...updated, ...removed]), "one");
    });
    b.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin !== "one") applyAwarenessUpdate(a, encodeAwarenessUpdate(b, [...added, ...updated, ...removed]), "two");
    });
    const bytes = await sampleDeck();
    const first = await mount({ bytes, doc: one, awareness: a });
    await until(() => first.seededCalls() === 1);
    await mount({ bytes, doc: two, awareness: b, seeder: false });
    await until(() => a.getStates().size === 2);
    // The follow bar is position:fixed at the top of the page; with the ribbon hidden it stays out.
    expect(document.body.textContent).not.toContain("Follow a collaborator");
    expect(document.querySelector(".pptx-editor [class*='fixed'][class*='top-2']")).toBeNull();
  });

  it("keeps a slide in view when a shared undo removes the current one", async () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    one.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "two") Y.applyUpdate(two, update, "one");
    });
    two.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "one") Y.applyUpdate(one, update, "two");
    });
    const bytes = await sampleDeck();
    const first = await mount({ bytes, doc: one });
    await until(() => first.seededCalls() === 1);
    const second = await mount({ bytes, doc: two, seeder: false });
    // The second person adds a slide after the last one and lands on it, then undoes it.
    await run(second, "next");
    await run(second, "next");
    await run(second, "new-slide");
    await until(() => slidesIn(two) === 4 && second.actions().find((action) => action.id === "next")?.disabled === true);
    await until(() => second.actions().find((action) => action.id === "undo")?.disabled === false);
    await run(second, "undo");
    await until(() => slidesIn(one) === 3 && slidesIn(two) === 3);
    // They are on the last slide that is left, and can still edit it.
    await until(() => second.host.querySelector("[data-pptx-chrome='slide-row'][aria-current='true']") !== null);
    await until(() => second.actions().find((action) => action.id === "next")?.disabled === true);
    const before = JSON.stringify(two.getArray(SLIDES_KEY).toJSON());
    await run(second, "text-box");
    await until(() => JSON.stringify(two.getArray(SLIDES_KEY).toJSON()) !== before);
  });

  it("picks slides from a sheet on a phone, with no sideways strip", async () => {
    const phone = window as unknown as { happyDOM?: { setViewport: (size: { width: number; height: number }) => void } };
    phone.happyDOM?.setViewport({ width: 390, height: 844 });
    const doc = new Y.Doc();
    const editor = await mount({ bytes: await longDeck(12), doc, compact: true });
    const picker = () => editor.host.querySelector<HTMLButtonElement>(".pptx-editor__picker-button");
    await until(() => picker()?.textContent === "Slide 1 of 12");

    // Nothing in the phone layout scrolls sideways: no thumbnail strip, no chip strip, no overflow-x container.
    const inside = [...editor.host.querySelectorAll<HTMLElement>(".pptx-editor *")];
    expect(editor.host.querySelector("[data-pptx-chrome='slide-list'], .pptx-editor__strip")).toBeNull();
    const sideways = inside.filter((element) => {
      const style = getComputedStyle(element);
      return /auto|scroll/.test(style.overflowX) || /overflow-x-(auto|scroll)/.test(element.getAttribute("class") ?? "");
    });
    expect(sideways.map((element) => element.className)).toEqual([]);

    await act(async () => picker()!.click());
    await until(() => rows().length === 12);
    expect(rows()[0]!.getAttribute("aria-current")).toBe("true");
    expect(rows()[0]!.textContent).toContain("Topic 1");
    expect(rows()[1]!.textContent).toContain("Slide 2");
    expect(rows().filter((row) => row.getAttribute("aria-current") === "true")).toHaveLength(1);

    await act(async () => rows()[8]!.click());
    await until(() => picker()?.textContent === "Slide 9 of 12");
    expect(editor.actions().find((action) => action.id === "prev")?.disabled).toBe(false);
    await act(async () => picker()!.click());
    await until(() => rows().length === 12);
    expect(rows()[8]!.getAttribute("aria-current")).toBe("true");
    expect(rows()[8]!.textContent).toContain("Topic 9");
    phone.happyDOM?.setViewport({ width: 1024, height: 768 });
  });

  it("on a phone, hides a text box's handles while it is typed in, and shows them again after", async () => {
    // The rules of pptx.css that hide an element: tests do not load CSS, so the file is read as it ships.
    const style = document.createElement("style");
    style.textContent = readFileSync(fileURLToPath(import.meta.url).replace(/pptx\.test\.tsx$/, "pptx.css"), "utf8");
    document.head.append(style);
    const hiding = [...(style.sheet?.cssRules ?? [])].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.style.display === "none");
    const hidden = (element: Element) => hiding.some((rule) => element.matches(rule.selectorText));

    for (const compact of [true, false]) {
      const doc = new Y.Doc();
      const editor = await mount({ bytes: await sampleDeck(), doc, compact });
      const title = [...editor.host.querySelectorAll<HTMLElement>("[data-pptx-element='true'][data-element-id]")].find((element) => element.textContent?.includes("Quarterly plan"));
      if (!title) throw new Error("no title box");
      const handles = () => editor.host.querySelector(`[data-pptx-selection-handle-host][data-pptx-handle-for="${title.dataset.elementId ?? ""}"]`);
      const typing = () => editor.host.querySelector("[data-inline-editor]");

      // A tap selects the box: its handles show.
      await act(async () => title.click());
      await until(() => handles() !== null);
      expect(hidden(handles()!)).toBe(false);

      // A second tap types in it: on a phone the handles go, on a wide screen they stay.
      await act(async () => title.click());
      await until(() => typing() !== null);
      expect(handles()).not.toBeNull();
      expect(hidden(handles()!)).toBe(compact);

      // Done typing: the box stays selected and its handles are back.
      await act(async () => (typing() as HTMLElement).blur());
      await until(() => typing() === null);
      expect(handles()).not.toBeNull();
      expect(hidden(handles()!)).toBe(false);
      for (const root of mounted.splice(0)) act(() => root.unmount());
      document.body.innerHTML = "";
    }
    style.remove();
  });

  it("makes a blank deck of one empty title slide", async () => {
    const blob = await blankFile();
    expect(blob.type).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    const deck = await readDeck(new Uint8Array(await blob.arrayBuffer()));
    expect(deck.slides).toBe(1);
  });
});
