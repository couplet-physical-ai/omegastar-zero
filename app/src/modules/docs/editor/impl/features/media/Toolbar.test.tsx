// @vitest-environment jsdom
// The media toolbar's "Open in a new tab" hands only URLs the schema allows to services.openLink.
// The popover stays hidden until floating-ui positions it (no layout in jsdom), so it is queried by label.
import "../../../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Editor, type JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildExtensions } from "../../extensions";
import type { DocServices } from "../../../types";
import type { FeatureCtx } from "../types";
import { mediaExtension } from "./extension";
import { MediaToolbar } from "./Toolbar";
import { unmarkedFields } from "../../../../../../ui/form/testing";

const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  editors.splice(0).forEach((e) => e.destroy());
});

function setup(block: JSONContent) {
  const openLink = vi.fn();
  const services = { openLink, openPage: () => {}, unfurl: async () => null } as unknown as DocServices;
  const ctx: FeatureCtx = { services, pageId: "p", user: { id: "u", name: "U", email: "u@x.com", color: "#fff" }, readOnly: () => false, ui: { openFind() {}, openShortcuts() {}, openLink: () => false } };
  const el = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({ element: el, extensions: buildExtensions({ extra: [mediaExtension(ctx)] }), content: { type: "doc", content: [block] } });
  editors.push(editor);
  return { editor, ctx, openLink, node: editor.state.doc.nodeAt(0)! };
}

/** The same node with a stored URL the schema refuses (a peer or an old client can still send one). */
const withUrl = (node: PMNode, url: string) => Object.create(node, { attrs: { value: { ...node.attrs, url } } }) as PMNode;

function clickOpen(block: JSONContent, url: string) {
  cleanup();
  const { editor, ctx, openLink, node } = setup(block);
  render(<MediaToolbar editor={editor} ctx={ctx} pos={0} node={withUrl(node, url)} onView={() => {}} />);
  fireEvent.click(document.querySelector("button[aria-label=\"Open in a new tab\"]")!);
  return openLink;
}

const card: JSONContent = { type: "linkCard", attrs: { url: "https://example.com/a" } };
const embed: JSONContent = { type: "embed", attrs: { provider: "youtube", url: "https://youtu.be/dQw4w9WgXcQ" } };

describe("media toolbar open", () => {
  it("never opens javascript: or file: URLs from a link card or an embed", () => {
    for (const block of [card, embed]) {
      for (const bad of ["javascript:alert(document.domain)", "file:///etc/passwd"]) expect(clickOpen(block, bad)).not.toHaveBeenCalled();
    }
  });

  it("opens allowed URLs", () => {
    expect(clickOpen(card, "https://example.com/b")).toHaveBeenCalledWith("https://example.com/b");
    expect(clickOpen(embed, "https://youtu.be/dQw4w9WgXcQ")).toHaveBeenCalledWith("https://youtu.be/dQw4w9WgXcQ");
  });
});

/** Opens the toolbar on `block` and its alt text or size form with `button`; the form's field. */
function openForm(block: JSONContent, button: string) {
  cleanup();
  const { editor, ctx, node } = setup(block);
  render(<MediaToolbar editor={editor} ctx={ctx} pos={0} node={node} onView={() => {}} />);
  fireEvent.click(document.querySelector(`button[aria-label="${button}"]`)!);
  return document.querySelector<HTMLInputElement>(".os-media-form input")!;
}
const mark = (input: HTMLInputElement) => input.labels?.[0]?.querySelector(".ui-field__mark")?.textContent;

describe("media toolbar forms", () => {
  it("an embed's height says Required, and an empty one is refused on the field", () => {
    const height = openForm(embed, "Resize");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark(height)).toBe("Required");
    expect(height.getAttribute("aria-required")).toBe("true");
    fireEvent.change(height, { target: { value: "" } });
    fireEvent.submit(height.form!);
    expect(height.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(`${height.id}-error`)?.textContent).toBe("Height is required.");
  });

  it("an image's alt text says Optional", () => {
    const alt = openForm({ type: "image", attrs: { src: "https://example.com/a.png", alt: "" } }, "Add alt text");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark(alt)).toBe("Optional");
  });
});
