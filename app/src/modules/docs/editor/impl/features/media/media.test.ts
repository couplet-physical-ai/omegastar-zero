// @vitest-environment jsdom
// Media feature: paste/drop of files → uploads → final nodes (order, size, failure, read-only, remote edits),
// the bare-URL paste menu, and the embed / link card commands.
import "../../../testing/setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { buildExtensions } from "../../extensions";
import { pmSchema } from "../../../../schema/pm";
import { runCommand } from "../commands";
import type { DocServices, UploadResult } from "../../../types";
import type { FeatureCtx } from "../types";
import { mediaExtension } from "./extension";
import { deps, MAX_IMAGE_BYTES } from "./uploads";
import { getMedia } from "./state";
import { bareUrl, wantsFiles } from "./paste";
import { refusal } from "./Prompts";

interface Deferred {
  file: File;
  resolve(r?: Partial<UploadResult>): void;
  reject(e: Error): void;
  progress?: (f: number) => void;
}

const ID = (n: number) => `0190f0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
let editor: Editor | null = null;
let calls: Deferred[] = [];
let readOnly = false;

function services(): DocServices {
  let n = 0;
  return {
    upload: (file, onProgress) =>
      new Promise<UploadResult>((resolve, reject) => {
        n += 1;
        const id = ID(n);
        calls.push({ file, progress: onProgress, reject, resolve: (r = {}) => resolve({ attachmentId: id, blobId: id, url: `https://f/${id}`, name: file.name, size: file.size, mime: file.type, ...r }) });
      }),
  } as DocServices;
}

const ctx = (): FeatureCtx => ({ services: services(), pageId: "p", user: { id: "u", name: "U", email: "u@x.com", color: "#fff" }, readOnly: () => readOnly, ui: { openFind() {}, openShortcuts() {}, openLink: () => false } });
const p = (text?: string): JSONContent => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });

function make(content: JSONContent, ydoc?: Y.Doc): Editor {
  const el = document.createElement("div");
  document.body.append(el);
  if (ydoc) prosemirrorJSONToYXmlFragment(pmSchema(), content, ydoc.getXmlFragment("default"));
  editor = new Editor({ element: el, extensions: buildExtensions({ ydoc, extra: [mediaExtension(ctx())] }), ...(ydoc ? {} : { content }) });
  return editor;
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const firstText = (n: JSONContent) => (n.content?.[0] as { text?: string } | undefined)?.text;
const types = (e: Editor) => ((e.getJSON().content ?? []) as JSONContent[]).map((n) => n.type + (firstText(n) ? `:${firstText(n)}` : ""));
const caret = (e: Editor, pos: number) => e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));

function data(opts: { files?: File[]; text?: string; html?: string }): DataTransfer {
  const files = opts.files ?? [];
  const map: Record<string, string> = { "text/plain": opts.text ?? "", "text/html": opts.html ?? "" };
  return { files, items: [], types: [...(files.length ? ["Files"] : []), ...Object.keys(map).filter((k) => map[k])], getData: (t: string) => map[t] ?? "" } as unknown as DataTransfer;
}

function paste(e: Editor, d: DataTransfer): boolean {
  const event = { clipboardData: d, preventDefault() {} } as unknown as ClipboardEvent;
  return !!e.view.someProp("handlePaste", (f) => f(e.view, event, e.state.doc.slice(0, 0)));
}

function key(e: Editor, k: string): boolean {
  const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  return !!e.view.someProp("handleKeyDown", (f) => f(e.view, ev));
}

const png = (name = "shot.png", size = 10) => new File([new Uint8Array(size)], name, { type: "image/png" });

beforeEach(() => {
  calls = [];
  readOnly = false;
  deps.imageSize = async () => ({ w: 1200, h: 800 });
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
});

describe("clipboard analysis", () => {
  it("takes files unless real text comes with them, and bare URLs only", () => {
    expect(wantsFiles(data({ files: [png()] }))).toBe(true);
    expect(wantsFiles(data({ files: [png()], text: "Quarterly numbers\tQ1", html: "<table><tr><td>Q1</td></tr></table>" }))).toBe(false);
    expect(wantsFiles(data({ files: [png()], text: " ", html: '<meta charset="utf-8"><img src="https://x.test/a.png">' }))).toBe(true);
    expect(wantsFiles(data({ files: [png()], html: "<table><tr><td></td></tr></table>" }))).toBe(false);
    expect(wantsFiles(data({ files: [png("a.png")], text: "a.png" }))).toBe(true);
    expect(bareUrl(data({ text: " https://www.youtube.com/watch?v=dQw4w9WgXcQ " }))).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(bareUrl(data({ text: "see https://x.com" }))).toBeNull();
    expect(bareUrl(data({ text: "javascript:alert(1)" }))).toBeNull();
    expect(bareUrl(data({ text: "www.example.com" }))).toBeNull();
  });
});

describe("file uploads", () => {
  it("pastes a screenshot: placeholder at once, then an image with attachment and natural size", async () => {
    const e = make(doc(p("Intro"), p()));
    caret(e, 8);
    expect(paste(e, data({ files: [png()] }))).toBe(true);
    await flush();
    expect(calls).toHaveLength(1);
    const ph = e.view.dom.querySelector(".os-upload--image .os-upload-box") as HTMLElement;
    expect(ph?.style.width).toBe("1200px");
    calls[0]!.progress?.(0.5);
    await new Promise((r) => setTimeout(r, 40));
    expect(e.view.dom.querySelector(".os-upload-label")?.textContent).toBe("Uploading 50%");
    calls[0]!.resolve();
    await flush();
    expect(types(e)).toEqual(["paragraph:Intro", "image", "paragraph"]);
    const img = e.getJSON().content![1]!.attrs!;
    expect(img).toMatchObject({ attachmentId: ID(1), blobId: ID(1), naturalWidth: 1200, naturalHeight: 800, align: "center", src: null });
    expect(img.blockId).toMatch(/^[0-9a-z]{10}$/);
    expect(e.view.dom.querySelector(".os-upload")).toBeNull();
    expect(getMedia(e.state).uploads).toHaveLength(0);
  });

  it("keeps the order of several files whatever finishes first; big images and PDFs become file cards", async () => {
    const e = make(doc(p("A"), p("B")));
    caret(e, 2);
    const big = new File([new Uint8Array(8)], "huge.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: MAX_IMAGE_BYTES + 1 });
    paste(e, data({ files: [png("one.png"), new File(["%PDF-1.7"], "spec.pdf", { type: "application/pdf" }), big] }));
    await flush();
    expect(calls.map((c) => c.file.name)).toEqual(["one.png", "spec.pdf", "huge.png"]);
    calls[2]!.resolve();
    await flush();
    calls[0]!.resolve();
    await flush();
    calls[1]!.resolve();
    await flush();
    expect(types(e)).toEqual(["paragraph:A", "image", "file", "file", "paragraph:B"]);
    expect(e.getJSON().content![2]!.attrs).toMatchObject({ name: "spec.pdf", mime: "application/pdf", attachmentId: ID(2) });
    expect(e.getJSON().content![3]!.attrs).toMatchObject({ name: "huge.png", attachmentId: ID(3) });
  });

  it("keeps two pastes at the same caret in paste order when the first finishes first", async () => {
    const e = make(doc(p("A"), p("B")));
    caret(e, 2);
    paste(e, data({ files: [png("first.png")] }));
    paste(e, data({ files: [new File(["x"], "second.zip", { type: "application/zip" })] }));
    await flush();
    calls[0]!.resolve();
    await flush();
    calls[1]!.resolve();
    await flush();
    expect(types(e)).toEqual(["paragraph:A", "image", "file", "paragraph:B"]);
  });

  it("shows a failure with retry and remove; nothing reaches the document until an upload succeeds", async () => {
    const e = make(doc(p("A")));
    caret(e, 2);
    paste(e, data({ files: [png()] }));
    await flush();
    calls[0]!.reject(new Error("Network error"));
    await flush();
    expect(e.view.dom.querySelector(".os-upload-err")?.textContent).toBe("Upload failed: Network error");
    expect(types(e)).toEqual(["paragraph:A"]);
    (e.view.dom.querySelector(".os-upload-btn") as HTMLButtonElement).click();
    await flush();
    expect(calls).toHaveLength(2);
    calls[1]!.reject(new Error("again"));
    await flush();
    const remove = [...e.view.dom.querySelectorAll<HTMLButtonElement>(".os-upload-btn")].find((b) => b.textContent === "Remove")!;
    remove.click();
    await flush();
    expect(e.view.dom.querySelector(".os-upload")).toBeNull();
    expect(types(e)).toEqual(["paragraph:A"]);
  });

  it("drops files from the OS (falls back to the caret when the drop point is no position) and ignores them read-only", async () => {
    const e = make(doc(p("A"), p("B")));
    caret(e, 5);
    e.view.posAtCoords = () => null;
    const drop = (files: File[]) => {
      const ev = { dataTransfer: data({ files }), clientX: 0, clientY: 0, preventDefault() {} } as unknown as DragEvent;
      return !!e.view.someProp("handleDrop", (f) => f(e.view, ev, e.state.doc.slice(0, 0), false));
    };
    expect(drop([png("drop.png")])).toBe(true);
    await flush();
    calls[0]!.resolve();
    await flush();
    expect(types(e)).toEqual(["paragraph:A", "paragraph:B", "image", "paragraph"]);
    readOnly = true;
    expect(drop([png("nope.png")])).toBe(false);
    expect(paste(e, data({ files: [png()] }))).toBe(false);
    expect(runCommand(e, "osInsertImage")).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("lands where the placeholder stands after a remote edit above it (Y relative anchor)", async () => {
    const ydoc = new Y.Doc();
    const e = make(doc(p("A"), p("B")), ydoc);
    await flush();
    caret(e, 5);
    paste(e, data({ files: [png()] }));
    await flush();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    const frag = peer.getXmlFragment("default");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText("Remote")]);
    frag.insert(0, [para]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)));
    await flush();
    expect(types(e)).toEqual(["paragraph:Remote", "paragraph:A", "paragraph:B"]);
    calls[0]!.resolve();
    await flush();
    expect(types(e)).toEqual(["paragraph:Remote", "paragraph:A", "paragraph:B", "image", "paragraph"]);
  });
});

describe("pasted URLs", () => {
  it("offers Embed / Link card / Link for an allow-listed URL on an empty line", () => {
    const e = make(doc(p("A"), p()));
    caret(e, 4);
    const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    expect(paste(e, data({ text: url }))).toBe(true);
    expect(getMedia(e.state).menu).toMatchObject({ url, embeddable: true, active: 0 });
    expect(e.getJSON().content![1]!.content![0]!.marks![0]).toMatchObject({ type: "link", attrs: { href: url } });
    expect(key(e, "Enter")).toBe(true);
    expect(types(e)).toEqual(["paragraph:A", "embed", "paragraph"]);
    expect(e.getJSON().content![1]!.attrs).toMatchObject({ provider: "youtube", url });
    expect(e.state.selection.$from.parent.type.name).toBe("paragraph");
  });

  it("offers Link card / Link for other URLs; typing keeps the plain link; mid-line pastes are left alone", () => {
    const e = make(doc(p("A"), p()));
    caret(e, 4);
    paste(e, data({ text: "https://example.com/blog" }));
    expect(getMedia(e.state).menu?.embeddable).toBe(false);
    key(e, "ArrowDown");
    expect(getMedia(e.state).menu?.active).toBe(1);
    key(e, "ArrowUp");
    e.commands.insertContent(" ");
    expect(getMedia(e.state).menu).toBeNull();
    expect(types(e)).toEqual(["paragraph:A", "paragraph:https://example.com/blog"]);
    caret(e, 2);
    expect(paste(e, data({ text: "https://example.com" }))).toBe(false);
  });

  it("turns the line into a link card", () => {
    const e = make(doc(p()));
    caret(e, 1);
    paste(e, data({ text: "https://example.com/blog" }));
    key(e, "Enter");
    expect(types(e)).toEqual(["linkCard", "paragraph"]);
    expect(e.getJSON().content![0]!.attrs).toMatchObject({ url: "https://example.com/blog" });
  });
});

describe("commands", () => {
  it("osInsertEmbed inserts an allow-listed URL and prompts otherwise (with the provider filter)", () => {
    const e = make(doc(p("A")));
    caret(e, 2);
    expect(runCommand(e, "osInsertEmbed", "https://www.loom.com/share/0123456789abcdef0123")).toBe(true);
    expect(types(e)).toEqual(["paragraph:A", "embed", "paragraph"]);
    runCommand(e, "osInsertEmbed", "https://example.com/video");
    expect(getMedia(e.state).prompt).toMatchObject({ kind: "embed", initial: "https://example.com/video" });
    runCommand(e, "osInsertEmbed", "https://youtu.be/dQw4w9WgXcQ", { provider: "figma" });
    expect(getMedia(e.state).prompt).toMatchObject({ kind: "embed", provider: "figma" });
    expect(types(e)).toEqual(["paragraph:A", "embed", "paragraph"]);
    runCommand(e, "osInsertEmbed");
    expect(getMedia(e.state).prompt?.initial).toBeUndefined();
  });

  it("osInsertLinkCard inserts a card for a web link and prompts without one", () => {
    const e = make(doc(p("A")));
    caret(e, 2);
    runCommand(e, "osInsertLinkCard", "https://example.com/");
    expect(types(e)).toEqual(["paragraph:A", "linkCard", "paragraph"]);
    runCommand(e, "osInsertLinkCard", "javascript:alert(1)");
    expect(getMedia(e.state).prompt?.kind).toBe("linkCard");
  });

  it("explains refusals in actionable words", () => {
    expect(refusal({ kind: "embed" }, "https://example.com/x")).toMatch(/can't be embedded. Embeds work with YouTube/);
    expect(refusal({ kind: "embed", provider: "figma" }, "https://youtu.be/dQw4w9WgXcQ")).toMatch(/^That is a YouTube link, not Figma/);
    expect(refusal({ kind: "embed", provider: "loom" }, "http://www.loom.com/share/x")).toMatch(/https:\/\//);
    expect(refusal({ kind: "embed" }, "https://youtu.be/dQw4w9WgXcQ")).toBeNull();
    expect(refusal({ kind: "linkCard" }, "notaurl")).toMatch(/full web link/);
  });
});
