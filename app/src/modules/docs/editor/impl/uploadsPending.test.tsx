// @vitest-environment jsdom
// The host hears how many uploads only this tab holds (uploading or failed), so it can warn before the page is left.
import "../testing/setup";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { DocEditor, preloadDocEditor } from "../DocEditor";
import { pmSchema } from "../../schema/pm";
import { loadKit } from "./paste/lazy";
import type { DocServices, UploadResult } from "../types";

const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 10000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
  return ok();
}

let unmount: (() => void) | null = null;
afterEach(() => unmount?.());

describe("onUploadsPending", { timeout: 30000 }, () => {
  beforeAll(() => Promise.all([preloadDocEditor(), loadKit()]), 30000);

  it("reports each change of the count, back to 0 once the upload lands", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [{ type: "paragraph" }] }, ydoc.getXmlFragment("default"));
    const done: ((r: UploadResult) => void)[] = [];
    const services = { upload: () => new Promise<UploadResult>((r) => done.push(r)) } as unknown as DocServices;
    const counts: number[] = [];
    const r = render(
      <DocEditor ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbar={false}
        onUploadsPending={(n) => void counts.push(n)} />,
    );
    unmount = () => r.unmount();
    const editor = () => (r.container.querySelector(".os-doc-live .ProseMirror") as unknown as { editor?: Editor } | null)?.editor ?? null;
    expect(await until(() => !!editor()?.isEditable)).toBe(true);
    const clipboardData = { files: [], items: [], types: ["text/html"], getData: (t: string) => (t === "text/html" ? `<p>x</p><img src="${PNG}">` : "") };
    act(() => void editor()!.view.pasteHTML(`<p>x</p><img src="${PNG}">`, { clipboardData, preventDefault() {} } as unknown as ClipboardEvent));
    expect(await until(() => done.length === 1)).toBe(true);
    expect(counts).toEqual([1]);
    const id = "0190f0a0-0000-7000-8000-000000000001";
    act(() => done[0]!({ attachmentId: id, blobId: id, url: "", name: "a.png", size: 1, mime: "image/png" }));
    expect(await until(() => counts.length === 2)).toBe(true);
    expect(counts).toEqual([1, 0]);
  });
});
