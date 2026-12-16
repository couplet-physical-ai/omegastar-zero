// Every embed provider, a link card and an external image: the "no third-party request on open" fixture.
import { parseEmbed } from "../embeds";

export const EMBED_URLS = [
  "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://www.loom.com/share/0123456789abcdef0123456789abcdef",
  "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view",
  "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit",
  "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit",
  "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit",
  "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Storage-block",
  // A canvas embed as an imported page stored it: no URL becomes one here, but the block still paints.
  "https://docs.example.com/c/019a8f2e-7c1d-7a3b-9c2e-00000000cccc",
];

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

export function embedsDoc() {
  const embeds = EMBED_URLS.map((url, i) => {
    const t = parseEmbed(url);
    return { type: "embed", attrs: { blockId: `emb${i}aaaaaa`, provider: t?.provider ?? "canvas", url: t?.href ?? url } };
  });
  return {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1, blockId: "embh1aaaaa" }, content: [{ type: "text", text: "Every embed" }] },
      p("Nothing on this page may load from a third party until a reader clicks an embed."),
      ...embeds,
      { type: "linkCard", attrs: { blockId: "emblcaaaaa", url: "https://github.com/yjs/yjs" } },
      { type: "image", attrs: { blockId: "embimgaaaa", src: "https://example.com/og.png", alt: "External image" } },
    ],
  };
}
