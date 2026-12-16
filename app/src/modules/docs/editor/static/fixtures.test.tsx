// @vitest-environment jsdom
// Canonical goldens of the small fixtures beside every-node.json, for docs-model's to_html: unknown-node.json
// (nodes and marks this schema does not know) and image-sized.json (stored image sizes, rendered with a file URL).
// Each moves with its .sha256 in one commit. Regenerate: UPDATE_GOLDEN=1 npx vitest run <this file>
import "../testing/setup";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DocStatic } from "../DocStatic";
import { canonicalize } from "./canonical";
import type { DocServices, FileRef } from "../types";
import { pmSchema } from "../../schema/pm";
import { loadEmbedView } from "../views/media";

const DIR = resolve(process.cwd(), "../contract/docs/schema/fixtures");
/** The server renders attachment URLs as `/files/<attachmentId>` for this comparison (its `attachment_url`). */
const FILES = { fileUrl: (ref: FileRef) => (ref.attachmentId ? `/files/${ref.attachmentId}` : null) } as DocServices;
const CASES: { name: string; services?: DocServices }[] = [{ name: "unknown-node" }, { name: "image-sized", services: FILES }];

describe.each(CASES)("$name.canonical.html", ({ name, services }) => {
  const raw = readFileSync(resolve(DIR, `${name}.json`));
  const html = () => canonicalize(renderToStaticMarkup(<DocStatic doc={JSON.parse(raw.toString())} width="narrow" services={services} />));

  it("was rendered from the committed fixture", () => {
    const sha = createHash("sha256").update(raw).digest("hex");
    if (process.env.UPDATE_GOLDEN) writeFileSync(resolve(DIR, `${name}.json.sha256`), `${sha}  ${name}.json\n`);
    expect(readFileSync(resolve(DIR, `${name}.json.sha256`), "utf8")).toBe(`${sha}  ${name}.json\n`);
  });

  it("is canonicalize(<DocStatic>) of the fixture", () => {
    const out = html();
    if (process.env.UPDATE_GOLDEN) writeFileSync(resolve(DIR, `${name}.canonical.html`), out);
    expect(out).toBe(readFileSync(resolve(DIR, `${name}.canonical.html`), "utf8"));
  });
});


// Embeds paint a box-only shell until their lazy chunk is in; these compare the full view.
beforeAll(() => loadEmbedView(), 30000);
const json = (name: string) => JSON.parse(readFileSync(resolve(DIR, `${name}.json`), "utf8"));

describe("what the small fixtures pin", () => {
  it("image-sized.json is schema-valid (unknown-node.json is not, on purpose)", () => {
    expect(() => pmSchema().nodeFromJSON(json("image-sized")).check()).not.toThrow();
    expect(() => pmSchema().nodeFromJSON(json("unknown-node"))).toThrow();
  });

  it("unknown nodes: placeholders only, nothing of the node; the unknown mark's text is plain", () => {
    const out = readFileSync(resolve(DIR, "unknown-node.canonical.html"), "utf8");
    expect(out.match(/<div class="os-unknown">Content this version cannot show<\/div>/g)).toHaveLength(3);
    expect(out.match(/<span class="os-unknown">Content this version cannot show<\/span>/g)).toHaveLength(1);
    expect(out).not.toMatch(/must-not-leak|hidden inner text|future|secret/i);
    expect(out).toContain("plain marked and <strong>bold</strong>");
  });

  it("stored sizes: width/height and an exact aspect-ratio on the img; none without a stored size", () => {
    const imgs = [...readFileSync(resolve(DIR, "image-sized.canonical.html"), "utf8").matchAll(/<img [^>]*>/g)].map((m) => m[0]);
    expect(imgs).toHaveLength(3);
    expect(imgs[0]).toMatch(/height="800" .*style="aspect-ratio: 1200 \/ 800" width="1200"/);
    expect(imgs[1]).toMatch(/height="360" .*style="aspect-ratio: 640 \/ 360" width="640"/);
    expect(imgs[2]).not.toMatch(/style=|width=|height=/);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
