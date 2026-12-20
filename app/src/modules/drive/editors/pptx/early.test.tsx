// @vitest-environment happy-dom
// The slides editor opens early.
// The frame mounts it while the room syncs, and the viewer reads the file meanwhile.
// It writes nothing into the room until the room has synced.
// Then it fills an empty room, or takes the room's slides.
// Each step waits on what the editor, the DOM or the room reports, never on a timer.
import { PptxHandler, PresentationBuilder } from "ooxml-core/pptx";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import type { OfficeEditorApi, OfficeEditorProps, ToolbarAction } from "../shared/types";
import PptxEditor from "./index";
import { SLIDES_KEY } from "./session";

// React schedules its own renders here: each step waits on a latch.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

interface Latch {
  promise: Promise<void>;
  open(): void;
}
function latch(): Latch {
  const held: { open?: () => void } = {};
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return { promise, open: () => held.open?.() };
}

/** Resolves once `check` holds for the DOM under `host`, looked at on every change there. */
function whenDom(host: HTMLElement, check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (check()) return resolve();
    const observer = new MutationObserver(() => {
      if (!check()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(host, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

/** Resolves once the room's doc holds `count` slides. */
function whenSlides(doc: Y.Doc, count: number): Promise<void> {
  const slides = doc.getArray(SLIDES_KEY);
  return new Promise((resolve) => {
    if (slides.length === count) return resolve();
    const watch = () => {
      if (slides.length !== count) return;
      slides.unobserve(watch);
      resolve();
    };
    slides.observe(watch);
  });
}

/** A three-slide deck of our own: a title, a text slide, a table. Built once; each test gets its own copy. */
let sample: Promise<Uint8Array> | null = null;
async function sampleDeck(): Promise<Uint8Array> {
  sample ??= buildDeck();
  return (await sample).slice();
}

async function buildDeck(): Promise<Uint8Array> {
  const { handler, data, createSlide } = await PresentationBuilder.create({ creator: "", title: "Sample" });
  data.slides.push(createSlide("Title Slide").addPlaceholder("ctrTitle" as never, "Quarterly plan").addPlaceholder("subTitle" as never, "Example Corp").build());
  data.slides.push(createSlide("Blank").addText("Second slide", { x: 40, y: 20, width: 400, height: 50 }).build());
  data.slides.push(
    createSlide("Blank")
      .addTable({ rows: [{ cells: [{ text: "Region" }, { text: "Total" }] }, { cells: [{ text: "North" }, { text: "12" }] }] } as never, { x: 40, y: 40, width: 500, height: 120 })
      .build(),
  );
  return handler.save(data.slides);
}

/** Each slide's words, in order. */
async function deckText(file: Blob | Uint8Array): Promise<string[]> {
  const data = await new PptxHandler().load(file instanceof Uint8Array ? file.slice().buffer : await file.arrayBuffer());
  const words = (value: unknown): string[] => {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    const own = typeof record.text === "string" && record.text ? [record.text] : [];
    return [...own, ...Object.entries(record).flatMap(([key, inner]) => (key === "text" ? [] : words(inner)))];
  };
  return data.slides.map((slide) => words(slide.elements).join(" "));
}

const ITEM = { id: "file-1", name: "Plan.pptx", kind: "file", mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } as unknown as DriveItem;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  document.body.innerHTML = "";
});

interface Mounted {
  host: HTMLElement;
  api(): OfficeEditorApi;
  /** The first toolbar with actions: the deck is open. */
  opened: Promise<void>;
  /** The next toolbar with actions from now on. */
  nextToolbar(): Promise<void>;
  seeded: Promise<void>;
  seededCalls(): number;
  actions(): readonly ToolbarAction[];
  render(props: Partial<OfficeEditorProps>): void;
}

function mount(props: Partial<OfficeEditorProps> & Pick<OfficeEditorProps, "bytes" | "doc">): Mounted {
  const host = document.createElement("div");
  host.style.width = props.compact ? "390px" : "1280px";
  host.style.height = "800px";
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const awareness = new Awareness(props.doc);
  awareness.setLocalStateField("user", { id: "u1", name: "Ada Example", color: "#3f6fb5" });
  let api: OfficeEditorApi | null = null;
  let actions: readonly ToolbarAction[] = [];
  const opened = latch();
  let next: Latch | null = null;
  const seeded = latch();
  let seededCalls = 0;
  let current: OfficeEditorProps = {
    item: ITEM,
    awareness,
    seeder: false,
    seeded: () => {
      seededCalls += 1;
      seeded.open();
    },
    readOnly: false,
    compact: false,
    setApi: (given) => (api = given),
    setToolbar: (given) => {
      actions = given;
      if (!given.length) return;
      opened.open();
      next?.open();
    },
    onChange: () => undefined,
    ...props,
  };
  const render = (more: Partial<OfficeEditorProps>) => {
    current = { ...current, ...more };
    root.render(<PptxEditor {...current} />);
  };
  render({});
  return {
    host,
    api: () => {
      if (!api) throw new Error("no api");
      return api;
    },
    opened: opened.promise,
    nextToolbar: () => {
      next = latch();
      return next.promise;
    },
    seeded: seeded.promise,
    seededCalls: () => seededCalls,
    actions: () => actions,
    render,
  };
}

/** `two` joins `one` the way a room's sync does, and the two stay joined. */
function join(one: Y.Doc, two: Y.Doc) {
  Y.applyUpdate(two, Y.encodeStateAsUpdate(one), "one");
  one.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "two") Y.applyUpdate(two, update, "one");
  });
  two.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "one") Y.applyUpdate(one, update, "two");
  });
}

describe("the slides editor, opened beside the room's sync", () => {
  it("opens the deck while the room syncs, writes nothing until then, and fills the room as the seeder after", async () => {
    const bytes = await sampleDeck();
    const doc = new Y.Doc();
    let writes = 0;
    doc.on("update", () => (writes += 1));
    const early = mount({ bytes, doc, synced: false });
    // The deck is open and has its toolbar; the room is not touched.
    await early.opened;
    expect(doc.getArray(SLIDES_KEY).length).toBe(0);
    expect(writes).toBe(0);
    expect(early.seededCalls()).toBe(0);

    // The room synced and this window fills it: the toolbar comes again, and the room holds the deck.
    const usable = early.nextToolbar();
    early.render({ synced: true, seeder: true });
    await usable;
    await early.seeded;
    await whenSlides(doc, 3);
    expect(early.seededCalls()).toBe(1);

    // The deck it saves is the file's.
    const words = await deckText(bytes);
    expect(words.join(" ")).toContain("Quarterly plan");
    expect(await deckText(await early.api().exportFile())).toEqual(words);
  });

  it("takes the room's slides when it joins, over the file it opened while the room synced", async () => {
    const bytes = await sampleDeck();
    // Someone filled the room from the file and added a slide since.
    const first = new Y.Doc();
    const filler = mount({ bytes, doc: first, seeder: true });
    await filler.seeded;
    await whenSlides(first, 3);
    await filler.opened;
    filler.actions().find((action) => action.id === "new-slide")?.run?.();
    await whenSlides(first, 4);

    const second = new Y.Doc();
    let writes = 0;
    second.on("update", (_update: Uint8Array, origin: unknown) => origin !== "one" && (writes += 1));
    const early = mount({ bytes, doc: second, synced: false });
    const slides = () => early.host.querySelector(".pptx-editor")?.getAttribute("data-slides");
    // It shows the file as it was, under the frame's first view, and writes nothing.
    await whenDom(early.host, () => slides() === "3");
    expect(writes).toBe(0);

    // The room syncs: the editor joins and shows the room's four slides.
    join(first, second);
    early.render({ synced: true });
    await whenDom(early.host, () => slides() === "4");
    expect(early.seededCalls()).toBe(0);
    expect(writes).toBe(0);
    expect(await deckText(await early.api().exportFile())).toEqual(await deckText(await filler.api().exportFile()));
  });
});
