// @vitest-environment jsdom
import "../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { buildExtensions } from "../extensions";
import { kitReady, loadKit } from "./lazy";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((e) => e.destroy()));

function dropEvent(html: string): Event {
  const e = new Event("drop", { bubbles: true, cancelable: true });
  const data: Record<string, string> = { "text/html": html, "text/plain": "Hello bold" };
  Object.assign(e, { clientX: 1, clientY: 1, dataTransfer: { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [] } });
  return e;
}

describe("drop before the paste kit has loaded", () => {
  it("waits for the kit and keeps the formatting (no plain-text fallback)", async () => {
    expect(kitReady()).toBeNull();
    const e = new Editor({ element: document.createElement("div"), extensions: buildExtensions(), content: "<p>x</p>" });
    editors.push(e);
    e.view.posAtCoords = () => ({ pos: 2, inside: -1, affinity: 0 });
    e.view.dom.dispatchEvent(dropEvent('<meta charset="utf-8"><p>Hello <b>bold</b></p>'));
    await loadKit();
    await new Promise((r) => setTimeout(r, 0));
    const json = JSON.stringify(e.getJSON());
    expect(json).toContain('"marks":[{"type":"bold"}],"text":"bold"');
  });
});
