// @vitest-environment jsdom
// `fileUrl` is synchronous; `subscribeFiles` says when to ask again. An external image the host had not signed yet
// is drawn in place once it has: no re-mount, no document change (no Yjs update, so no undo step).
import "../testing/setup";
import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "<svg></svg>" }) } }));

const SRC = "https://cdn.example.com/chart.png";
const doc = {
  type: "doc",
  content: [{ type: "image", attrs: { blockId: "img1aaaaaa", src: SRC, alt: "Chart", naturalWidth: 1200, naturalHeight: 600 } }],
};

/** A host that signs external images later and tells the editor through subscribeFiles. */
function signingHost() {
  const signed = new Map<string, string>();
  const subs = new Set<() => void>();
  const services = {
    fileUrl: (ref: { src?: string | null }) => (ref.src ? (signed.get(ref.src) ?? null) : null),
    subscribeFiles: (fn: () => void) => (subs.add(fn), () => void subs.delete(fn)),
    openLink: () => {},
    resolvePage: async () => ({ noAccess: true }),
  } as unknown as DocServices;
  const sign = () => {
    signed.set(SRC, `/api/v1/docs/unfurl/image?u=${encodeURIComponent(SRC)}&sig=1`);
    act(() => subs.forEach((fn) => fn()));
  };
  return { services, sign, subs };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe("subscribeFiles", () => {
  it("static: a still placeholder of the stored size, then the image in place", async () => {
    const host = signingHost();
    const r = render(<DocStatic doc={doc} width="narrow" services={host.services} />);
    const figure = r.container.querySelector("figure")!;
    const pending = figure.querySelector(".os-image-missing.is-pending") as HTMLElement;
    expect(pending.textContent).toContain("cdn.example.com");
    expect(pending.querySelector("a")?.getAttribute("href")).toBe(SRC);
    expect(pending.style.aspectRatio).toBe("1200 / 600");
    expect(figure.querySelector("img")).toBeNull();
    host.sign();
    expect(r.container.querySelector("figure")).toBe(figure);
    expect(figure.querySelector("img")?.getAttribute("src")).toMatch(/^\/api\/v1\/docs\/unfurl\/image/);
    r.unmount();
    expect(host.subs.size).toBe(0);
  });

  it("live editor: no Yjs update and no re-mount when the URL arrives", async () => {
    const host = signingHost();
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
    const updates: Uint8Array[] = [];
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const l = render(
      <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={host.services} toolbarEl={null} onMounted={() => {}} />,
    );
    await flush();
    ydoc.on("update", (u: Uint8Array) => updates.push(u));
    const figure = l.container.querySelector("figure")!;
    expect(figure.querySelector(".is-pending")).not.toBeNull();
    host.sign();
    await flush();
    expect(l.container.querySelector("figure")).toBe(figure);
    expect(figure.querySelector("img")).not.toBeNull();
    expect(updates).toHaveLength(0);
    l.unmount();
  });

  it("a stored size fixes the image box before and after load; a missing one is written back once (edit level)", async () => {
    const services = { fileUrl: () => "/f/1", openLink: () => {} } as unknown as DocServices;
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    expect((r.container.querySelector("img") as HTMLImageElement).style.aspectRatio).toBe("1200 / 600");
    r.unmount();
    const bare = { type: "doc", content: [{ type: "image", attrs: { blockId: "img2aaaaaa", attachmentId: "019a8f2e-7c1d-7a3b-9c2e-0123456789ad", alt: "x" } }] };
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), bare, ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const l = render(
      <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />,
    );
    await flush();
    const img = l.container.querySelector("img") as HTMLImageElement;
    expect(img.style.aspectRatio).toBe("");
    Object.defineProperties(img, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
    act(() => void img.dispatchEvent(new Event("load")));
    await flush();
    const stored = (ydoc.getXmlFragment("default").get(0) as Y.XmlElement).getAttributes();
    expect([stored.naturalWidth, stored.naturalHeight]).toEqual([1600, 900]);
    expect((l.container.querySelector("img") as HTMLImageElement).style.aspectRatio).toBe("1600 / 900");
    l.unmount();
  });

  it("a host without subscribeFiles behaves as before", () => {
    const services = { fileUrl: () => "/f/1", openLink: () => {} } as unknown as DocServices;
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    expect(r.container.querySelector("img")?.getAttribute("src")).toBe("/f/1");
    r.unmount();
  });
});
