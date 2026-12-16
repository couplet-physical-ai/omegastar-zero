// @vitest-environment jsdom
// Media views: link-card layout choice, safe image sources, and what static paint renders.
import "../testing/setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { bannerRatio, cardVariant, EmbedView, FileView, ImageView, LinkCardView, loadEmbedView, safeSrc } from "./media";
import { prime } from "./cache";
import { staticKit, ViewKitContext } from "./kit";
import type { DocServices, LinkPreview } from "../types";
import type { NodeAttrsMap } from "../../schema/types";

describe("link card variant", () => {
  it("banner for wide real images, text for icons or none, thumb otherwise or while the size is unknown", () => {
    expect(cardVariant(true, { width: 1200, height: 630 })).toBe("banner");
    expect(cardVariant(true, { width: 399, height: 200 })).toBe("thumb");
    expect(cardVariant(true, { width: 800, height: 600 })).toBe("thumb");
    expect(cardVariant(true, { width: 32, height: 32 })).toBe("text");
    expect(cardVariant(true, null)).toBe("thumb");
    expect(cardVariant(false, { width: 1200, height: 630 })).toBe("text");
    expect([bannerRatio(null), bannerRatio({ width: 1000, height: 1000 }), bannerRatio({ width: 3000, height: 1000 })]).toEqual([1.91, 1.75, 2.4]);
  });

  it("renders only https or same-origin image paths", () => {
    expect(safeSrc("https://cdn.example/a.png")).toBe("https://cdn.example/a.png");
    expect(safeSrc("/api/v1/docs/unfurl/image?u=x&sig=y")).toBe("/api/v1/docs/unfurl/image?u=x&sig=y");
    for (const bad of ["http://x/a.png", "//evil.example/a.png", "/\\evil.example", "data:image/png;base64,AA", "javascript:alert(1)", "", null]) expect(safeSrc(bad)).toBeNull();
  });
});

function card(url: string, preview: LinkPreview | null) {
  const unfurl = async () => preview;
  prime(`unfurl:${url}`, unfurl);
  const services = { unfurl, openLink: () => {} } as unknown as DocServices;
  return render(
    <ViewKitContext.Provider value={staticKit({ services })}>
      <LinkCardView attrs={{ blockId: "lc1aaaaaaa", url } as NodeAttrsMap["linkCard"]} selected={false} />
    </ViewKitContext.Provider>,
  );
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

describe("LinkCardView", () => {
  it("picks banner from the declared image size and falls back to text when the image breaks", async () => {
    const r = card("https://example.com/a", { title: "Example", description: "Heat batteries", image: "/api/v1/docs/unfurl/image?u=og&sig=1", imageWidth: 1200, imageHeight: 630, site: "Example", favicon: "http://insecure.example/f.ico" });
    await settle();
    const root = r.container.querySelector(".os-linkcard")!;
    expect(root.getAttribute("data-variant")).toBe("banner");
    expect(root.querySelector(".os-linkcard-title")?.textContent).toBe("Example");
    expect(root.querySelector(".os-linkcard-favicon")).toBeNull();
    expect(root.querySelector(".os-linkcard-site > svg")).not.toBeNull();
    fireEvent.error(root.querySelector(".os-linkcard-banner img")!);
    expect(root.getAttribute("data-variant")).toBe("text");
    r.unmount();
  });

  it("starts as a thumbnail when the size is unknown and upgrades once the image loads wide", async () => {
    const r = card("https://example.com/b", { title: "B", image: "/api/v1/docs/unfurl/image?u=1&sig=2" });
    await settle();
    const root = r.container.querySelector(".os-linkcard")!;
    expect(root.getAttribute("data-variant")).toBe("thumb");
    const img = root.querySelector(".os-linkcard-thumb img") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 1600 });
    Object.defineProperty(img, "naturalHeight", { value: 800 });
    fireEvent.load(img);
    expect(root.getAttribute("data-variant")).toBe("banner");
    r.unmount();
  });

  it("shows the URL as a text card when there is no preview, never an unsafe image", async () => {
    const r = card("https://example.com/c", { title: "C", image: "data:image/png;base64,AA" });
    await settle();
    expect(r.container.querySelector(".os-linkcard")?.getAttribute("data-variant")).toBe("text");
    expect(r.container.querySelector("img")).toBeNull();
    r.unmount();
  });
});

describe("ImageView", () => {
  it("asks fileUrl for attachments and https sources only", () => {
    const seen: unknown[] = [];
    const services = { fileUrl: (ref: unknown) => (seen.push(ref), "https://files.example/x") } as unknown as DocServices;
    const attrs = { blockId: "im1aaaaaaa", attachmentId: null, blobId: null, src: "http://insecure.example/a.png", alt: "A", caption: null, width: null, naturalWidth: 10, naturalHeight: 5, align: "center" } as NodeAttrsMap["image"];
    const r = render(
      <ViewKitContext.Provider value={staticKit({ services })}>
        <ImageView attrs={attrs} selected={false} />
      </ViewKitContext.Provider>,
    );
    expect(seen[0]).toEqual({ attachmentId: null, blobId: null, src: null });
    expect(r.container.querySelector(".os-image-handle")).toBeNull();
    r.unmount();
  });
});

describe("server rendering", () => {
  it("renders every media view with renderToStaticMarkup (no client-only hooks)", () => {
    const html = renderToStaticMarkup(
      <ViewKitContext.Provider value={staticKit({})}>
        <ImageView attrs={{ blockId: "im1aaaaaaa", attachmentId: null, blobId: null, src: null, alt: "A", caption: "Cap", width: null, naturalWidth: 10, naturalHeight: 5, align: "wrapLeft" } as NodeAttrsMap["image"]} selected={false} />
        <FileView attrs={{ blockId: "fi1aaaaaaa", attachmentId: null, blobId: null, name: "a.pdf", size: 10, mime: "application/pdf" } as NodeAttrsMap["file"]} selected={false} />
        <EmbedView attrs={{ blockId: "em1aaaaaaa", provider: "youtube", url: "https://youtu.be/dQw4w9WgXcQ", height: 300 } as NodeAttrsMap["embed"]} selected={false} />
        <LinkCardView attrs={{ blockId: "lc1aaaaaaa", url: "https://example.com/" } as NodeAttrsMap["linkCard"]} selected={false} />
      </ViewKitContext.Provider>,
    );
    expect(html).toContain('data-align="wrapLeft"');
    expect(html).toContain("<figcaption>Cap</figcaption>");
    expect(html).toContain('style="height:300px"');
    expect(html).toContain('data-variant="text"');
    expect(html).not.toContain("os-embed-shield");
  });
});

describe("unsafe stored URLs", () => {
  // The embed's links come with its lazy chunk: without it these checks would pass on a shell with no links at all.
  beforeAll(() => loadEmbedView(), 30000);
  const BAD = ["javascript:alert(document.domain)", "file:///etc/passwd"];
  function mount(view: React.ReactNode) {
    const openLink = vi.fn();
    const services = { unfurl: async () => null, openLink } as unknown as DocServices;
    const r = render(<ViewKitContext.Provider value={staticKit({ services })}>{view}</ViewKitContext.Provider>);
    const links = Array.from(r.container.querySelectorAll("a"));
    links.forEach((a) => fireEvent.click(a));
    return { openLink, hrefs: links.map((a) => a.getAttribute("href")).filter(Boolean), r };
  }

  it("get no href and never reach openLink from an embed (row and player) or a link card", () => {
    for (const url of BAD) {
      for (const provider of ["gdocs", "youtube"]) {
        const m = mount(<EmbedView attrs={{ blockId: "em1aaaaaaa", provider, url, height: null } as NodeAttrsMap["embed"]} selected={false} />);
        expect([m.hrefs, m.openLink.mock.calls]).toEqual([[], []]);
        m.r.unmount();
      }
      const c = mount(<LinkCardView attrs={{ blockId: "lc1aaaaaaa", url } as NodeAttrsMap["linkCard"]} selected={false} />);
      expect([c.hrefs, c.openLink.mock.calls]).toEqual([[], []]);
      c.r.unmount();
    }
  });

  it("still open allowed URLs", () => {
    const m = mount(<EmbedView attrs={{ blockId: "em1aaaaaaa", provider: "gdocs", url: "https://docs.google.com/document/d/abcdefghij/edit", height: null } as NodeAttrsMap["embed"]} selected={false} />);
    expect(m.openLink).toHaveBeenCalledWith("https://docs.google.com/document/d/abcdefghij/edit");
    m.r.unmount();
  });
});
