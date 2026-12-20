// The whole-document tasks of blocking_versions/export/upgrade/pages give byte for byte what the event-loop code
// they replace gave. They do so inline and in core's worker pool alike. The documents are above INLINE_BYTES,
// with stored whole-number floats, page links and mentions.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  F64,
  OmzError,
  jsonText,
  parseJson,
  runBlocking,
  setBlockingInline,
  shutdownBlocking,
} from "../../core/index.ts";
import * as Y from "yjs";

import { Doc, FRAGMENT, fromMarkdown, HtmlOpts, mentions, refs, toHtml, toMarkdownWith, toText } from "../../lib/docmodel/index.ts";

import { tasks as copyTasks } from "./blocking_copy.ts";
import { deflated, tasks as exportTasks, zipFiles } from "./blocking_export.ts";
import { remapped } from "./blocking_copy.ts";
import { tasks as pagesTasks } from "./blocking_pages.ts";
import { tasks as templatesTasks } from "./blocking_templates.ts";
import { tasks as upgradeTasks, yState } from "./blocking_upgrade.ts";
import { tasks as versionsTasks } from "./blocking_versions.ts";
import { changes, storedDoc } from "./diff.ts";
import { docFromWire, docWire } from "./doc_wire.ts";
import * as render from "./m3/export/render.ts";
import { Page, Source } from "./m3/export/render.ts";
import { ExportZip } from "./m3/export/tree.ts";
import { readZip } from "./m3/export/zip_check.ts";
import { INLINE_BYTES } from "./offload.ts";
import { lenient, parse, prepare, render as pageRender, section } from "./pages_prepare.ts";
import * as content from "./upgrade/content.ts";

const LINKED = "0193a1b2-0000-7000-8000-0000000000c1";
const ANA = "0193a1b2-0000-7000-8000-0000000000a1";

/** A stored page of `blocks` sections: headings, text, a page link, a mention and an image with float sizes. */
function storedText(blocks: number): string {
  const body: unknown[] = [];
  for (let n = 0; n < blocks; n += 1) {
    const i = String(n).padStart(6, "0");
    body.push({ type: "heading", attrs: { blockId: `h${i}`, level: 2 }, content: [{ type: "text", text: `Part ${i}` }] });
    body.push({
      type: "paragraph",
      attrs: { blockId: `p${i}` },
      content: [
        { type: "text", text: `Body ${i} `.repeat(20) },
        { type: "pageLink", attrs: { pageId: LINKED } },
        { type: "mention", attrs: { id: ANA, label: "Ana" } },
      ],
    });
    body.push({ type: "image", attrs: { blockId: `i${i}`, src: "/x.png", width: new F64(50) } });
  }
  return jsonText({ content: body, type: "doc" });
}

const big = storedText(400);
const bigger = storedText(420).replace('"Body 000007 ', '"Body seven ');
const bytes = (text: string) => new TextEncoder().encode(text);

/** The page fragment a Yjs state holds (the state's bytes carry a random client id). */
function yText(state: Uint8Array): string {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  return ydoc.getXmlFragment(FRAGMENT).toString();
}

/** `value` with every `state` replaced by the fragment it holds. */
function states<T>(value: T): T {
  if (value instanceof Uint8Array || typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = k === "state" ? yText(v as Uint8Array) : v;
  return out as T;
}

/** `name` both ways: inline (the function) and in the pool; both answers equal, the pool's returned. */
async function both<T>(fn: (args: never) => T, name: string, args: unknown, same = states): Promise<T> {
  const inline = fn(structuredClone(args) as never);
  setBlockingInline(false);
  const pooled = await runBlocking<T>(`docs.${name}`, args);
  expect(same(pooled) as unknown).toEqual(same(inline));
  return pooled;
}

/** `value` with every block id blanked: markdown gets fresh random ids each time it is read. */
function noIds<T>(value: T): T {
  const ids = /((?:blockId|\\"id)[^A-Za-z0-9_-]{1,6})[A-Za-z0-9_-]{6,64}/g;
  return JSON.parse(JSON.stringify(value).replace(ids, "$1ID")) as T;
}

afterAll(async () => {
  await shutdownBlocking();
});

// Each test converts megabyte documents inline and in the pool, twice; on a loaded machine that passes 5 s.
setDefaultTimeout(60_000);

describe("blocking tasks", () => {
  test("inputs are large enough to go to the pool", () => {
    expect(big.length).toBeGreaterThan(INLINE_BYTES);
  });

  test("documents cross threads unchanged", () => {
    const doc = storedDoc(parseJson(big) as never);
    expect(jsonText(docFromWire(docWire(doc)).toJson())).toBe(jsonText(doc.toJson()));
    expect(jsonText(docFromWire(docWire(doc)).toJson())).toContain('"width":50.0');
  });

  test("version reads equal the event-loop reads in every format", async () => {
    const stored = parseJson(big);
    const doc = storedDoc(stored as never);
    expect(await both(versionsTasks.versionJson, "versionJson", { content: bytes(big) })).toBe(jsonText(stored));
    expect(await both(versionsTasks.versionText, "versionText", { content: bytes(big) })).toBe(toText(doc));
    const read = await both(versionsTasks.versionRead, "versionRead", {
      content: bytes(big),
      format: "markdown",
      block_ids: true,
    });
    expect("doc" in read && read.page_ids).toEqual([LINKED]);
    if (!("doc" in read)) throw new Error("expected the links");
    const titles = { [LINKED]: "Linked page" };
    const pageTitle = (id: string) => (id === LINKED ? "Linked page" : undefined);
    for (const [format, blockIds, expected] of [
      ["markdown", true, toMarkdownWith(doc, { blockIds: true, pageTitle })],
      ["markdown", false, toMarkdownWith(doc, { blockIds: false, pageTitle })],
      ["html", true, toHtml(doc, { ...HtmlOpts.default(), pageTitle })],
    ] as const) {
      const args = { doc: read.doc, format, block_ids: blockIds, titles };
      expect(await both(versionsTasks.versionRender, "versionRender", args)).toBe(expected);
    }
    const unlinked = jsonText({ content: [{ type: "paragraph", attrs: { blockId: "plain-0" }, content: [{ type: "text", text: "x".repeat(70_000) }] }], type: "doc" });
    const done = await both(versionsTasks.versionRead, "versionRead", { content: bytes(unlinked), format: "html", block_ids: true });
    expect(done).toEqual({ content: toHtml(storedDoc(parseJson(unlinked) as never), HtmlOpts.default()) });
  });

  test("version diffs equal the event-loop diff", async () => {
    const expected = jsonText(changes(storedDoc(parseJson(big) as never), storedDoc(parseJson(bigger) as never)));
    expect(await both(versionsTasks.versionDiff, "versionDiff", { from: bytes(big), to: bytes(bigger) })).toBe(expected);
    expect(JSON.parse(expected).length).toBeGreaterThan(20);
  });

  test("exports equal the event-loop files, single and zipped", async () => {
    const damage = jsonText({ blocks: [], cut: "too many nodes", elements: 0 });
    const src = Source.new(LINKED, "Big page", "wide", parseJson(big) as never, parseJson(damage));
    const titles = { [LINKED]: "Linked page" };
    for (const kind of [Page.Markdown, Page.Html, Page.Print]) {
      const page = { kind, id: LINKED, title: "Big page", width: "wide", content: bytes(big), damage: bytes(damage), deflate: false };
      const read = await both(exportTasks.exportRead, "exportRead", page);
      if (!("linked" in read)) throw new Error("expected the links");
      expect(read.linked.page_ids).toEqual([...refs(src.doc).pageIds]);
      const args = { ...page, doc: read.linked.doc, cut: read.linked.cut, titles };
      const out = await both(exportTasks.exportRender, "exportRender", args);
      expect(new TextDecoder().decode(out.bytes)).toBe(render.page(kind, src, titles));
      expect(out.cut).toBe(true);
    }
    // A zip entry from the pool's deflate stream is the text deflated on the event loop, and unpacks to the text.
    const text = new TextEncoder().encode(render.page(Page.Markdown, src, titles));
    const page = { kind: Page.Markdown, id: LINKED, title: "Big page", width: "wide", content: bytes(big), damage: bytes(damage), deflate: true };
    const read = await both(exportTasks.exportRead, "exportRead", page);
    if (!("linked" in read)) throw new Error("expected the links");
    const entry = await both(exportTasks.exportRender, "exportRender", { ...page, doc: read.linked.doc, cut: true, titles });
    expect({ ...entry, cut: undefined }).toEqual({ ...deflated(text), cut: undefined });
    const writer = new ExportZip();
    writer.add("big-page-000000c1/index.md", entry);
    const zipped = await writer.finish();
    const [unpacked] = await readZip(zipped);
    expect(Buffer.from(unpacked?.data ?? []).equals(Buffer.from(text))).toBe(true);
    expect(unpacked?.descriptor).toBe(false);
    // The archive task: in the pool (streams moved in, the archive moved back) it writes what it writes here.
    const files: [string, Uint8Array][] = [["big-page-000000c1/index.md", deflated(text).bytes]];
    const archive = zipFiles({ files: files.map(([name, stream]) => [name, stream.slice()]) });
    setBlockingInline(false);
    const moved = files[0]?.[1] as Uint8Array;
    const pooledZip = await runBlocking<Uint8Array>("docs.exportZip", { files }, { transfer: [moved.buffer as ArrayBuffer] });
    expect(moved.byteLength).toBe(0);
    expect(Buffer.from(pooledZip).equals(Buffer.from(archive))).toBe(true);
    expect(Buffer.from(zipped).equals(Buffer.from(archive))).toBe(true);
    // Without page links the first task renders at once.
    const plain = jsonText({ content: [{ type: "paragraph", attrs: { blockId: "plain-0" }, content: [{ type: "text", text: "y".repeat(70_000) }] }], type: "doc" });
    const done = await both(exportTasks.exportRead, "exportRead", { ...page, content: bytes(plain), deflate: false });
    const plainSrc = Source.new(LINKED, "Big page", "wide", parseJson(plain) as never, parseJson(damage));
    if (!("done" in done)) throw new Error("expected a file");
    expect(new TextDecoder().decode(done.done.bytes)).toBe(render.page(Page.Markdown, plainSrc, {}));
  });

  test("page reads equal the event-loop read", async () => {
    const stored = parseJson(big);
    const doc = lenient(stored);
    for (const format of ["json", "markdown", "html", "text", "none"]) {
      const out = await both(pagesTasks.pageRender, "pageRender", { content: bytes(big), block: null, format });
      if (format === "json") expect(out).toEqual({ json: jsonText(pageRender(format, doc)) });
      else expect(out).toEqual({ value: pageRender(format, doc) as string | null });
    }
    const part = section(doc, "h000003") as Doc;
    expect(await both(pagesTasks.pageRender, "pageRender", { content: bytes(big), block: "h000003", format: "json" })).toEqual({
      json: jsonText(part.toJson()),
    });
    expect(await both(pagesTasks.pageRender, "pageRender", { content: bytes(big), block: "nope", format: "json" })).toEqual({
      missing: true,
    });
  });

  test("page creates equal the event-loop create, errors included", async () => {
    const stored = parseJson(big);
    const p = prepare(parse("json", stored));
    const out = await both(pagesTasks.pageCreate, "pageCreate", { format: "json", text: big });
    expect(out).toEqual({
      json: jsonText(p.json),
      text: p.text,
      outline: jsonText(p.outline),
      mentions: mentions(parse("json", stored)),
    });
    const md = toMarkdownWith(storedDoc(stored as never), { blockIds: false, pageTitle: () => undefined });
    const fromMd = await both(pagesTasks.pageCreate, "pageCreate", { format: "markdown", text: md }, noIds);
    const mdDoc = parse("markdown", md);
    expect(noIds(fromMd.json)).toBe(noIds(jsonText(prepare(mdDoc).json)));
    expect(fromMd.mentions).toEqual(mentions(mdDoc));
    // A refusal comes back as the same OmzError: schema (400) and size (413).
    const bad = big.replace('"type":"heading"', '"type":"nope"');
    const tooBig = storedText(12_000);
    for (const text of [bad, tooBig]) {
      const inline = (() => {
        try {
          prepare(parse("json", parseJson(text)));
        } catch (e) {
          return e as OmzError;
        }
        throw new Error("expected a refusal");
      })();
      setBlockingInline(false);
      const pooled = await runBlocking("docs.pageCreate", { format: "json", text }).then(
        () => null,
        (e: unknown) => e as OmzError,
      );
      expect(pooled).toBeInstanceOf(OmzError);
      expect([pooled?.status(), pooled?.code, pooled?.message, pooled?.hint]).toEqual([
        inline.status(),
        inline.code,
        inline.message,
        inline.hint,
      ]);
    }
  });

  test("copies and templates equal the event-loop work", async () => {
    const stored = parseJson(big);
    const remap = new Map([["att-old", "att-new"]]);
    const copied = remapped(lenient(stored), remap);
    const p = prepare(copied);
    const copy = await both(copyTasks.copyPage, "copyPage", { content: bytes(big), remap });
    expect(copy).toEqual({ json: jsonText(p.json), text: p.text, outline: jsonText(p.outline) });
    const t = prepare(lenient(stored));
    const fromStored = await both(templatesTasks.templatePrepare, "templatePrepare", { content: bytes(big) });
    expect(fromStored).toEqual({ json: jsonText(t.json), text: t.text, outline: jsonText(t.outline) });
    expect(await both(templatesTasks.templateJson, "templateJson", { content: bytes(big) })).toBe(jsonText(lenient(stored).toJson()));
    const wire = await both(templatesTasks.templateParse, "templateParse", { format: "json", text: big });
    expect(jsonText(docFromWire(wire).toJson())).toBe(jsonText(parse("json", stored).toJson()));
    const fromBody = await both(templatesTasks.templatePrepare, "templatePrepare", { doc: wire });
    expect(fromBody).toEqual({ json: jsonText(t.json), text: t.text, outline: jsonText(t.outline) });
    const empty = await both(templatesTasks.templatePrepare, "templatePrepare", { empty: true }, noIds);
    expect(noIds(empty)).toEqual(noIds({ json: jsonText(prepare(Doc.empty()).json), text: "", outline: "[]" }));
  });

  test("v0.1 conversions equal the event-loop conversion", async () => {
    const known = { files: new Map<string, string>(), names: new Map([["ana", { id: ANA, name: "Ana" }]]) };
    const value = parseJson(big) as content.Value;
    const converted = content.page(value, known, "plain");
    const p = prepare(converted.doc);
    const page = await both(upgradeTasks.upgradePage, "upgradePage", { content: bytes(big), refs: known, plain_text: "plain" });
    expect(page.json).toBe(jsonText(p.json));
    expect(page.text).toBe(p.text);
    expect(page.outline).toBe(jsonText(p.outline));
    expect(yText(page.state)).toBe(yText(yState(converted.doc)));
    expect(page.mentions).toEqual(mentions(converted.doc));
    expect(page.damaged).toBe(converted.damaged > 0);
    const version = await both(upgradeTasks.upgradeVersion, "upgradeVersion", { content: bytes(big), refs: known });
    const vdoc = content.page(value, known, content.allText(value)).doc;
    expect(states(version)).toEqual(states({ json: jsonText(vdoc.toJson()), state: yState(vdoc) }));
    const body = `Hello @ana ${"words ".repeat(20_000)}`;
    const comment = await both(upgradeTasks.upgradeComment, "upgradeComment", { body, refs: known }, noIds);
    const cdoc = content.page(fromMarkdown(content.commentMarkdown(body)).toJson() as content.Value, known, body).doc;
    expect(noIds(comment)).toEqual(noIds({ json: jsonText(cdoc.toJson()), text: toText(cdoc), mentions: mentions(cdoc) }));
    expect(comment.mentions).toEqual([ANA]);
    const template = await both(upgradeTasks.upgradeTemplate, "upgradeTemplate", { content: bytes(big), refs: content.emptyRefs() });
    expect(template).toBe(jsonText(content.page(value, content.emptyRefs(), content.allText(value)).doc.toJson()));
    // A body over the page limit falls back to its plain text, as `prepare(..).ok()` did.
    const huge = storedText(12_000);
    const fell = await both(upgradeTasks.upgradePage, "upgradePage", { content: bytes(huge), refs: known, plain_text: "kept text" }, (v) =>
      noIds(states(v)),
    );
    expect(fell.damaged).toBe(true);
    expect(fell.text).toContain("kept text");
  });
});
