// @vitest-environment jsdom
// Golden static HTML of the every-node fixture: docs-model tests the server's to_html against this file.
// Regenerate after a deliberate DOM change: UPDATE_GOLDEN=1 npx vitest run src/modules/docs/editor/static/golden.test.tsx
import "../testing/setup";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DocStatic } from "../DocStatic";
import every from "../../../../../../contract/docs/schema/fixtures/every-node.json";
import { loadEmbedView } from "../views/media";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "" }) } }));

const FIXTURES = resolve(process.cwd(), "../contract/docs/schema/fixtures");
const FILE = resolve(FIXTURES, "every-node.static.html");
/** sha256 of the every-node.json both goldens were rendered from (docmodel checks its copy against it). */
const SHA_FILE = resolve(FIXTURES, "every-node.json.sha256");
const toLocaleDate = Date.prototype.toLocaleDateString;
// Dates render in the viewer's locale; the golden pins en-US so it is the same on every machine.
const pinned = vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date, _l, o) {
  return toLocaleDate.call(this, "en-US", o);
});
afterAll(() => pinned.mockRestore());


// Embeds paint a box-only shell until their lazy chunk is in; these compare the full view.
beforeAll(() => loadEmbedView(), 30000);
describe("every-node.static.html", () => {
  it("was rendered from the committed every-node.json (fixture, goldens, CANONICAL.md move in one commit)", () => {
    const sha = createHash("sha256").update(readFileSync(resolve(FIXTURES, "every-node.json"))).digest("hex");
    if (process.env.UPDATE_GOLDEN) writeFileSync(SHA_FILE, `${sha}  every-node.json\n`);
    expect(readFileSync(SHA_FILE, "utf8")).toBe(`${sha}  every-node.json\n`);
  });

  it("is renderToStaticMarkup(<DocStatic>) of the every-node fixture (no services, narrow)", () => {
    const html = renderToStaticMarkup(<DocStatic doc={every} width="narrow" />);
    if (process.env.UPDATE_GOLDEN) writeFileSync(FILE, html);
    expect(html).toBe(readFileSync(FILE, "utf8"));
  });
});
