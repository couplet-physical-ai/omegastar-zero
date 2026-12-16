// @vitest-environment jsdom
// A node this client's schema does not know (written by a newer client) renders as one neutral placeholder,
// block or inline, and never shows its attributes or content. The server emits the same (contract/docs/schema/CANONICAL.md).
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { DocStatic } from "../DocStatic";

const doc = {
  type: "doc",
  content: [
    { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "before " }, { type: "futureChip", attrs: { label: "SECRET-ATTR" } }, { type: "text", text: " after" }] },
    { type: "futureWidget", attrs: { blockId: "fw1aaaaaaa", html: "<img src=x onerror=alert(1)>" }, content: [{ type: "paragraph", content: [{ type: "text", text: "HIDDEN-TEXT" }] }] },
    { type: "paragraph", attrs: { blockId: "p2aaaaaaaa" }, content: [{ type: "text", text: "marked", marks: [{ type: "futureMark", attrs: { x: "SECRET-MARK" } }] }] },
  ],
};

describe("unknown nodes in DocStatic", () => {
  it("block and inline placeholders, nothing of the node itself", () => {
    const r = render(<DocStatic doc={doc} width="narrow" />);
    const body = r.container.querySelector(".os-doc-body")!;
    const block = body.querySelector(":scope > div.os-unknown")!;
    expect(block.outerHTML).toBe('<div class="os-unknown">Content this version cannot show</div>');
    const inline = body.querySelector("p span.os-unknown")!;
    expect(inline.outerHTML).toBe('<span class="os-unknown">Content this version cannot show</span>');
    expect(body.innerHTML).not.toMatch(/SECRET|HIDDEN|onerror|futureWidget|futureChip/);
    expect(body.querySelectorAll("p")[0]!.textContent).toBe("before Content this version cannot show after");
    expect(body.querySelectorAll("p")[1]!.textContent).toBe("marked");
    r.unmount();
  });
});
