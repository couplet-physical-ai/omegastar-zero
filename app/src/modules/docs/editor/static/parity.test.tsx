// @vitest-environment jsdom
// DocStatic must paint the same DOM as the live editor, so the takeover causes no layout shift.
import "../testing/setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import { highlightSettled, kickHighlighting } from "../impl/features/rich/codeHighlight";
import type { Editor } from "@tiptap/core";
import every from "../../../../../../contract/docs/schema/fixtures/every-node.json";
import type { DocServices } from "../types";
import { loadEmbedView } from "../views/media";

vi.mock("mermaid", () => ({
  default: { initialize: () => {}, render: async () => ({ svg: "<svg data-test=\"diagram\"></svg>" }) },
}));

const services = {
  resolvePage: async () => ({ title: "Docs launch plan", space: "ENG", icon: null }),
  fileUrl: () => "https://files.example/x.png",
} as unknown as DocServices;

const styleKey = (css: string) =>
  css
    .split(";")
    .map((d) => d.trim().replace(/\s*:\s*/, ": "))
    .filter(Boolean)
    .toSorted()
    .join("; ");

/** Same element tree with attributes sorted, styles canonical, and editor-only attributes removed. */
function canonical(el: Element): string {
  const attrs = [...el.attributes]
    .map((a) => [a.name, a.name === "style" ? styleKey(a.value) : a.value] as const)
    .filter(([k, v]) => !(k === "style" && !v))
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("");
  const kids = [...el.childNodes].map((c) => (c.nodeType === 3 ? c.textContent : c.nodeType === 1 ? canonical(c as Element) : "")).join("");
  return `<${el.tagName.toLowerCase()}${attrs}>${kids}</${el.tagName.toLowerCase()}>`;
}

/** Editor-only attributes that do not affect layout. */
function normalize(html: string): string {
  const box = document.createElement("div");
  box.innerHTML = html;
  unwrapColour(box);
  for (const el of box.querySelectorAll("*")) {
    el.removeAttribute("contenteditable");
    el.removeAttribute("draggable");
    el.removeAttribute("spellcheck");
    el.removeAttribute("aria-hidden");
    el.removeAttribute("readonly");
    el.removeAttribute("placeholder");
    el.classList.remove("ProseMirror-selectednode", "is-editor-empty", "has-focus");
    if (el.getAttribute("class") === "") el.removeAttribute("class");
    if (el instanceof HTMLInputElement) el.removeAttribute("checked");
  }
  return canonical(box);
}

/** Live code colour (DocStatic paints none; compared span by span in impl/features/rich/codeColour.test.tsx). */
const COLOUR = 'span[class^="hljs-"]';
function unwrapColour(box: Element) {
  for (const span of box.querySelectorAll(COLOUR)) span.replaceWith(...span.childNodes);
  box.normalize();
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};


// Embeds paint a box-only shell until their lazy chunk is in; these compare the full view.
beforeAll(() => loadEmbedView(), 30000);
describe("DocStatic ↔ live editor DOM parity", () => {
  it("paints the every-node fixture identically", async () => {
    await import("../views/katex");
    await import("../views/mermaid");
    const s = render(<DocStatic doc={every} width="narrow" services={services} />);
    await flush();
    const staticHtml = normalize(s.container.querySelector(".ProseMirror")!.innerHTML);
    s.unmount();

    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), every, ydoc.getXmlFragment("default"));
    const awareness = new Awareness(ydoc);
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const l = render(
      <DocEditorImpl ydoc={ydoc} awareness={awareness} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />,
    );
    await flush();
    const pm = () => l.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
    kickHighlighting(pm().editor.view);
    await act(() => highlightSettled(pm().editor.view));
    const colour = [...pm().querySelectorAll(COLOUR)];
    expect(colour.length).toBeGreaterThan(0);
    expect(colour.filter((e) => [...e.attributes].some((a) => a.name !== "class"))).toEqual([]);
    const liveHtml = normalize(pm().innerHTML);
    l.unmount();
    expect(staticHtml).toBe(liveHtml);
  });
});
