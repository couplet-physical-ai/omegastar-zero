// Compare images with and without stored sizes against the editor's `image-sized.canonical.html` golden.
// The fixture uses a file URL service for `/files/<attachmentId>` and checks pending boxes for external images.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Doc, HtmlOpts, Node, fromHtml, repair, toHtml, validate } from "../index.ts";
import * as json from "../json.ts";
import { type Json, JsonFloat, type JsonObject } from "../json.ts";
import {
  type El,
  canonical,
  canonicalize,
  cls,
  extraAttr,
  findAll,
  firstDifference,
  htmlOf,
  parse,
  serialize,
} from "./canonical_html/mod.ts";

const contract = (p: string): string =>
  readFileSync(new URL(`../../../../../contract/docs/schema/${p}`, import.meta.url), "utf8");
const FIXTURE = contract("fixtures/image-sized.json");
const GOLDEN = contract("fixtures/image-sized.canonical.html");

function fixture(): Doc {
  return validate(json.parse(FIXTURE));
}

function files(): HtmlOpts {
  return { ...HtmlOpts.default(), attachmentUrl: "/files/{id}" };
}

function expectDocEq(a: Doc, b: Doc, msg?: string): void {
  if (!a.eq(b)) expect(json.stringify(a.toJson()), msg).toBe(json.stringify(b.toJson()));
  expect(a.eq(b), msg).toBe(true);
}

/** CANONICAL.md row "node attrs the view does not show": ids and the stored width ride as `data-*`. */
function roundTripAttrs(ours: El): void {
  const figures: El[] = [];
  findAll(ours, cls("os-image"), figures);
  expect(figures.length).toBe(3);
  const want: [string, string][][] = [
    [
      ["data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b1"],
      ["data-width", "480"],
    ],
    [["data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b2"]],
    [["data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b3"]],
  ];
  let at = 0;
  editFigures(ours, (fig) => {
    for (const [k, v] of want[at] ?? []) extraAttr(fig, k, v);
    at += 1;
  });
}

function editFigures(el: El, f: (e: El) => void): void {
  for (const kid of el.kids) {
    if (kid.kind !== "El") continue;
    if (kid.el.hasClass("os-image")) f(kid.el);
    else editFigures(kid.el, f);
  }
}

function image(attrs: JsonObject): Doc {
  const a: JsonObject = { blockId: "imgaaaaaaa", alt: "", src: null, attachmentId: null };
  for (const [k, v] of Object.entries(attrs)) json.set(a, k, v);
  const doc: Json = { type: "doc", content: [{ type: "image", attrs: a }] };
  return validate(doc);
}

function figure(doc: Doc, opts: HtmlOpts): string {
  const figs: El[] = [];
  const root = canonicalize(parse(toHtml(doc, opts)));
  findAll(root, cls("os-image"), figs);
  const f = figs[0];
  return f === undefined ? "" : htmlOf(f);
}

function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

const proxy = (u: string): string | undefined => `/api/v1/unfurl/image?u=${u}`;

describe("image_sized", () => {
  test("sized_images_are_the_clients_exactly", () => {
    const doc = fixture();
    const ours = canonicalize(parse(toHtml(doc, files())));
    roundTripAttrs(ours);
    const a = serialize(ours);
    const b = serialize(canonicalize(parse(GOLDEN)));
    if (a !== b) throw new Error(firstDifference(a, b));
    expectDocEq(fromHtml(toHtml(doc, files())), doc, "and it reads back exactly");
  });

  test("external_images_are_pending_unless_the_host_proxies_them", () => {
    const sized = image({ src: "https://www.cdn.example/a.png", naturalWidth: 300, naturalHeight: 200 });
    const pending = [
      '<figure class="os-image" data-align="center" data-block-id="imgaaaaaaa" data-natural-height="200" ',
      'data-natural-width="300"><div class="os-image-frame" style="width: 300px"><div aria-label="Image from ',
      'cdn.example" class="is-pending os-image-missing" role="img" style="aspect-ratio: 300 / 200"><span ',
      'class="os-image-host">cdn.example</span><a href="https://www.cdn.example/a.png" rel="noopener noreferrer ',
      'nofollow" target="_blank">Open original</a></div></div></figure>',
    ].join("");
    expect(figure(sized, HtmlOpts.default()), "no proxy hook").toBe(pending);
    const same: HtmlOpts = { ...HtmlOpts.default(), imageProxy: (u) => u };
    expect(figure(sized, same), "a hook answering the same URL does not proxy it").toBe(pending);
    const proxied = figure(sized, { ...HtmlOpts.default(), imageProxy: proxy });
    expect(proxied.includes('src="/api/v1/unfurl/image?u=https://www.cdn.example/a.png"'), proxied).toBe(true);
    expect(proxied.includes('style="aspect-ratio: 300 / 200" width="300"'), proxied).toBe(true);
    for (const doc of [sized, image({ src: "https://cdn.example/b.png", alt: "A plot" })]) {
      const out = toHtml(doc, HtmlOpts.default());
      expect(out.includes("<img"), `never a third-party <img>: ${out}`).toBe(false);
      expectDocEq(fromHtml(out), doc, "the pending box reads back to the same image");
    }
  });

  test("pending_labels_and_alts_read_back_exactly", () => {
    const alts = ["", "A plot", "Image from cdn.example", "Image unavailable"];
    for (const alt of alts) {
      const doc = image({ src: "https://cdn.example/b.png", alt });
      const out = toHtml(doc, HtmlOpts.default());
      expectDocEq(fromHtml(out), doc, `alt ${JSON.stringify(alt)}: ${out}`);
    }
    const unlabelled = figure(image({ src: "https://cdn.example/b.png" }), HtmlOpts.default());
    expect(unlabelled.includes('aria-label="Image from cdn.example"'), unlabelled).toBe(true);
  });

  test("sizes_reach_the_markup_only_as_positive_integers", () => {
    const none = figure(image({ attachmentId: "019a8f2e-7c1d-7a3b-9c2e-0123456789b3" }), files());
    expect(
      !none.includes("aspect-ratio") && !none.includes("width=") && !none.includes("height="),
      none,
    ).toBe(true);
    expect(none.includes('decoding="async"') && none.includes('loading="lazy"'), none).toBe(true);
    const node = Node.element("image", {}, []);
    json.set(node.attrs, "naturalWidth", new JsonFloat(640));
    json.set(node.attrs, "naturalHeight", 360);
    json.set(node.attrs, "attachmentId", "019a8f2e-7c1d-7a3b-9c2e-0123456789b3");
    const doc = repair(Node.element("doc", {}, [node]));
    const out = canonical(toHtml(doc, files()));
    expect(out.includes('height="360"') && out.includes("aspect-ratio: 640 / 360"), out).toBe(true);
    const standalone = toHtml(fixture(), { ...files(), standalone: true });
    expect(count(standalone, 'loading="lazy"'), "lazy in the standalone page too").toBe(3);
  });
});
