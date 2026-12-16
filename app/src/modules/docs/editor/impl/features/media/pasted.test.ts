// @vitest-environment jsdom
// Images inside pasted HTML: data: images upload like pasted files, Word's file:// images take the clipboard's
// files, and what cannot be copied leaves a local note (never its URL, never a fetch). Plus the pending-upload count.
import "../../../testing/setup";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { buildExtensions } from "../../extensions";
import { loadKit } from "../../paste/lazy";
import { makeApi } from "../../api";
import type { DocServices, UploadResult } from "../../../types";
import type { FeatureCtx } from "../types";
import { loadUploads, mediaExtension } from "./extension";
import { deps } from "./uploads";
import { getMedia } from "./state";

type Call = { file: File; resolve(): void; reject(e: Error): void };
const ID = (n: number) => `0190f0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let editor: Editor | null = null;
let calls: Call[] = [];

function services(): DocServices {
  let n = 0;
  const upload = (file: File) =>
    new Promise<UploadResult>((resolve, reject) => {
      const id = ID((n += 1));
      calls.push({ file, reject, resolve: () => resolve({ attachmentId: id, blobId: id, url: `https://f/${id}`, name: file.name, size: file.size, mime: file.type }) });
    });
  return { upload } as unknown as DocServices;
}

const ctx = (): FeatureCtx => ({ services: services(), pageId: "p", user: { id: "u", name: "U", email: "u@x.com", color: "#fff" }, readOnly: () => false, ui: { openFind() {}, openShortcuts() {}, openLink: () => false } });
const p = (text?: string): JSONContent => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });

function make(): Editor {
  const el = document.createElement("div");
  document.body.append(el);
  editor = new Editor({ element: el, extensions: buildExtensions({ extra: [mediaExtension(ctx())] }), content: { type: "doc", content: [p()] } });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
  return editor;
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const png = (name: string) => new File([new Uint8Array(4)], name, { type: "image/png" });

function pasteHtml(e: Editor, html: string, files: File[] = []): void {
  const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
  const map: Record<string, string> = { "text/html": html, "text/plain": text };
  const clipboardData = { files, items: [], types: [...(files.length ? ["Files"] : []), "text/html", "text/plain"], getData: (t: string) => map[t] ?? "" };
  e.view.pasteHTML(html, { clipboardData, preventDefault() {} } as unknown as ClipboardEvent);
}

const shape = (e: Editor) => (e.getJSON().content ?? []).map((n) => (n.type === "image" ? `image:${n.attrs?.attachmentId === null ? "none" : "up"}` : `${n.type}:${(n.content?.[0] as { text?: string } | undefined)?.text ?? ""}`));

beforeAll(async () => {
  await Promise.all([loadKit(), loadUploads()]);
});

beforeEach(() => {
  calls = [];
  deps.imageSize = async () => ({ w: 10, h: 10 });
});

afterEach(() => {
  calls.forEach((c) => c.reject(new Error("end")));
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("images in pasted HTML", () => {
  it("uploads a data: image where it stood; the data: URL never reaches the page or the DOM", async () => {
    const e = make();
    pasteHtml(e, `<p>before</p><img src="${PNG}" alt="chart"><p>after</p>`);
    expect(shape(e)).toEqual(["paragraph:before", "paragraph:after"]);
    await flush();
    expect(calls.map((c) => [c.file.name, c.file.type, c.file.size])).toEqual([["pasted-image.png", "image/png", 70]]);
    expect(e.view.dom.querySelector(".os-upload--image")).not.toBeNull();
    expect(e.view.dom.innerHTML).not.toContain("data:image");
    calls[0]!.resolve();
    await flush();
    expect(shape(e)).toEqual(["paragraph:before", "image:up", "paragraph:after"]);
  });

  it("Word: file:// images take the clipboard's image files in order", async () => {
    const e = make();
    const word = '<p class=MsoNormal>one<img src="file:///C:/T/clip_image002.png"></p><p>two</p><p><img src="file:///C:/T/clip_image004.png">three</p>';
    pasteHtml(e, word, [png("a.png"), png("b.png")]);
    await flush();
    expect(calls.map((c) => c.file.name)).toEqual(["a.png", "b.png"]);
    calls[1]!.resolve();
    await flush();
    calls[0]!.resolve();
    await flush();
    expect(shape(e)).toEqual(["paragraph:one", "image:up", "paragraph:two", "image:up", "paragraph:three"]);
    expect(e.view.dom.querySelector(".os-paste-lost")).toBeNull();
  });

  it("Word with counts that do not line up: the text stays, the files land after it, the images leave notes", async () => {
    const e = make();
    pasteHtml(e, '<p>one</p><img src="file:///a.png"><p>two</p><img src="file:///b.png">', [png("only.png")]);
    await flush();
    expect(calls.map((c) => c.file.name)).toEqual(["only.png"]);
    expect(e.view.dom.querySelectorAll(".os-paste-lost")).toHaveLength(2);
    calls[0]!.resolve();
    await flush();
    expect(shape(e).slice(0, 3)).toEqual(["paragraph:one", "paragraph:two", "image:up"]);
  });

  it("http:, cid: and blob: images leave a neutral removable note: no <img>, no link, no upload, no fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
    const e = make();
    pasteHtml(e, '<p>before</p><img src="http://intranet.local/a.png"><img src="cid:image001.png@01D"><p>after</p>');
    await flush();
    expect(shape(e)).toEqual(["paragraph:before", "paragraph:after"]);
    const notes = [...e.view.dom.querySelectorAll<HTMLElement>(".os-paste-lost")];
    expect(notes.map((n) => n.textContent)).toEqual(Array(2).fill("This image could not be copiedPaste the image on its ownRemove"));
    expect(notes.some((n) => n.querySelector("img, a, iframe, [src], [href]"))).toBe(false);
    expect(e.view.dom.innerHTML).not.toContain("intranet.local");
    expect([calls.length, fetchSpy.mock.calls.length]).toEqual([0, 0]);
    notes[0]!.querySelector("button")!.click();
    expect(e.view.dom.querySelectorAll(".os-paste-lost")).toHaveLength(1);
    expect(getMedia(e.state).lost).toHaveLength(1);
  });
});

describe("pending uploads", () => {
  it("counts uploads not in the page yet (uploading or failed) through the API handle", async () => {
    const e = make();
    const api = makeApi(e, { openFind() {}, openShortcuts() {} });
    pasteHtml(e, `<p>x</p><img src="${PNG}"><img src="${PNG}">`);
    await flush();
    expect(api.pendingUploads()).toBe(2);
    calls[0]!.reject(new Error("offline"));
    calls[1]!.resolve();
    await flush();
    expect(api.pendingUploads()).toBe(1);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
