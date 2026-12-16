// @vitest-environment jsdom
// Opening a page contacts no third party: embeds are click-to-load posters, link-card and image resources come only
// through the host's proxy. Checked on the static paint and on the live editor, with every embed provider present.
import "../testing/setup";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import { EMBED_URLS, embedsDoc } from "../dev/embedsDoc";
import type { DocServices } from "../types";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "<svg></svg>" }) } }));

const services = {
  unfurl: async () => ({ title: "A page", image: "https://cdn.third.example/og.png", favicon: "https://third.example/favicon.ico", imageWidth: 1200, imageHeight: 630 }),
  fileUrl: (ref: { src?: string | null }) => (ref.src ? `/proxy?u=${encodeURIComponent(ref.src)}` : null),
  resolvePage: async () => ({ noAccess: true }),
  openLink: () => {},
} as unknown as DocServices;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

/** Every URL the DOM would fetch by itself (iframes, images, media, styles, scripts). */
function fetched(root: Element): string[] {
  const sel = "iframe[src], img[src], source[src], video[src], audio[src], link[href], script[src], object[data], embed[src]";
  return [...root.querySelectorAll(sel)].map((el) => el.getAttribute("src") ?? el.getAttribute("href") ?? el.getAttribute("data") ?? "");
}
const thirdParty = (urls: string[]) => urls.filter((u) => !u.startsWith("/") || u.startsWith("//"));

describe("page open contacts no third party", () => {
  it("covers every embed provider", () => {
    const nodes = embedsDoc().content as { type: string; attrs?: { provider?: string } }[];
    const providers = nodes.filter((n) => n.type === "embed").map((n) => n.attrs?.provider);
    expect(new Set(providers).size).toBe(EMBED_URLS.length);
    expect(providers.length).toBe(8);
  });

  it("static paint: posters only, proxied images, no iframe", async () => {
    const s = render(<DocStatic doc={embedsDoc()} width="narrow" services={services} />);
    await flush();
    expect(s.container.querySelectorAll("iframe")).toHaveLength(0);
    expect(s.container.querySelectorAll(".os-embed-play")).toHaveLength(8);
    expect(thirdParty(fetched(s.container))).toEqual([]);
    s.unmount();
  });

  it("without a proxy, external images are not rendered at all", async () => {
    const bare = { ...services, fileUrl: (r: { src?: string | null }) => r.src ?? null } as unknown as DocServices;
    const s = render(<DocStatic doc={embedsDoc()} width="narrow" services={bare} />);
    await flush();
    expect(thirdParty(fetched(s.container))).toEqual([]);
    s.unmount();
  });

  it("a URL-shaped title stays one line cut in the middle, whole in its text and its tooltip", async () => {
    const url = "https://example.com/a/very/long/path/to/the/commissioning/checklist/edit";
    const doc = { type: "doc", content: [{ type: "embed", attrs: { provider: "figma", url: "https://www.figma.com/file/Zz9clip/clip-test" } }] };
    const s = render(<DocStatic doc={doc} width="narrow" services={{ ...services, unfurl: async () => ({ title: url }) } as DocServices} />);
    await flush();
    const row = s.container.querySelector('[data-provider="figma"] .os-embed-row b')!;
    expect(row.getAttribute("title")).toBe(url);
    expect(row.textContent).toBe(url);
    expect([...row.querySelectorAll(".os-clip > span")].map((x) => x.textContent!.length)).toEqual([url.length - 16, 16]);
    s.unmount();
  });

  it("posters: a player's thumbnail lands inside the same frame box; a document row loads to the full frame", async () => {
    const s = render(<DocStatic doc={embedsDoc()} width="narrow" services={services} />);
    const yt = s.container.querySelector('[data-provider="youtube"]')!;
    const box = yt.querySelector(".os-embed-frame") as HTMLElement;
    const before = box.style.paddingBottom;
    await flush();
    expect(yt.querySelector(".os-embed-frame")).toBe(box);
    expect(box.style.paddingBottom).toBe(before);
    expect(yt.querySelector(".os-embed-poster.has-thumb img.os-embed-thumb")?.getAttribute("src")).toMatch(/^\/proxy\?u=/);
    const fig = s.container.querySelector('[data-provider="figma"]')!;
    expect(fig.classList.contains("is-row")).toBe(true);
    expect((fig.querySelector(".os-embed-frame") as HTMLElement).getAttribute("style")).toBeNull();
    expect(fig.querySelector(".os-embed-foot")).toBeNull();
    fireEvent.click(fig.querySelector(".os-embed-play")!);
    for (let i = 0; i < 50 && !fig.querySelector("iframe"); i += 1) await flush();
    expect(fig.classList.contains("is-row")).toBe(false);
    expect(fig.querySelectorAll("iframe")).toHaveLength(1);
    expect(s.container.querySelectorAll("iframe")).toHaveLength(1);
    s.unmount();
  });

  it("live editor: same, and one click loads exactly one sandboxed lazy iframe", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), embedsDoc(), ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const l = render(
      <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />,
    );
    await flush();
    expect(l.container.querySelectorAll("iframe")).toHaveLength(0);
    expect(thirdParty(fetched(l.container))).toEqual([]);
    fireEvent.click(l.container.querySelectorAll<HTMLButtonElement>(".os-embed-play")[0]!);
    await flush();
    const frames = l.container.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.getAttribute("src")).toMatch(/^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?.*autoplay=1/);
    expect(frames[0]!.getAttribute("loading")).toBe("lazy");
    expect(frames[0]!.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(frames[0]!.getAttribute("sandbox")).toContain("allow-scripts");
    l.unmount();
  });
});
