// @vitest-environment jsdom
// The embed allow-list: accepted URL shapes, the exact iframe src, the stored canonical URL, and refusals.
import "./testing/setup";
import { describe, expect, it } from "vitest";
import { embedProvider, EMBED_PROVIDERS, parseEmbed, youtubeStart } from "./embeds";
import { attrError, nodeSpec } from "../schema";

const ok: [string, string, string][] = [
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "youtube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
  ["https://youtu.be/dQw4w9WgXcQ?t=1m30s", "youtube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90"],
  ["https://m.youtube.com/shorts/dQw4w9WgXcQ", "youtube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=42s", "youtube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=42"],
  ["https://www.loom.com/share/0123456789abcdef0123456789abcdef", "loom", "https://www.loom.com/embed/0123456789abcdef0123456789abcdef"],
  ["https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view?usp=sharing", "gdrive", "https://drive.google.com/file/d/1AbCdEfGhIjKlMn/preview"],
  ["https://drive.google.com/open?id=1AbCdEfGhIjKlMn", "gdrive", "https://drive.google.com/file/d/1AbCdEfGhIjKlMn/preview"],
  ["https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn", "gdrive", "https://drive.google.com/embeddedfolderview?id=1AbCdEfGhIjKlMn#list"],
  ["https://docs.google.com/document/d/1AbCdEfGhIjKlMn/edit", "gdocs", "https://docs.google.com/document/d/1AbCdEfGhIjKlMn/preview"],
  ["https://docs.google.com/document/u/1/d/1AbCdEfGhIjKlMn/edit", "gdocs", "https://docs.google.com/document/d/1AbCdEfGhIjKlMn/preview"],
  ["https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/edit#gid=0", "gsheets", "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/preview"],
  ["https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn/edit", "gslides", "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn/embed"],
  ["https://www.figma.com/design/AbCdEf123456/Site?node-id=1-2", "figma", "https://www.figma.com/embed?embed_host=docs&url=https%3A%2F%2Fwww.figma.com%2Fdesign%2FAbCdEf123456%2FSite%3Fnode-id%3D1-2"],
];

const refused = [
  "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://www.youtube.com/watch?v=short",
  "https://user:pw@www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
  "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
  "https://www.loom.com/share/not-hex!",
  "https://docs.google.com/forms/d/1AbCdEfGhIjKlMn/viewform",
  "https://www.figma.com/community/file/123",
  // No canvas app here: canvas links stay links.
  "https://docs.example.com/c/019a8f2e-7c1d-7a3b-9c2e-0123456789ab",
  "omegastar://canvas/019A8F2E-7C1D-7A3B-9C2E-0123456789AB",
  "javascript:alert(1)",
  "not a url",
];

describe("parseEmbed", () => {
  it.each(ok)("accepts %s", (url, provider, src) => {
    const t = parseEmbed(url);
    expect(t?.provider).toBe(provider);
    expect(t?.src).toBe(src);
    expect(t?.src.startsWith("https://")).toBe(true);
    expect(attrError(nodeSpec("embed")!.attrs.find((a) => a.name === "url")!, t!.href)).toBeNull();
  });

  it.each(refused)("refuses %s", (url) => {
    expect(parseEmbed(url)).toBeNull();
  });

  it("knows every schema provider, with a label", () => {
    const schemaProviders = nodeSpec("embed")!.attrs.find((a) => a.name === "provider")!;
    const values = (schemaProviders as { values?: string[] }).values ?? [];
    expect(EMBED_PROVIDERS.map((p) => p.id).toSorted()).toEqual([...values].toSorted());
    expect(embedProvider("figma")?.label).toBe("Figma");
    expect(embedProvider("nope")).toBeUndefined();
  });

  it("reads YouTube start times", () => {
    expect([youtubeStart("90"), youtubeStart("90s"), youtubeStart("1m30s"), youtubeStart("1h2m3s"), youtubeStart("x"), youtubeStart(null)]).toEqual([90, 90, 90, 3723, 0, 0]);
  });
});
