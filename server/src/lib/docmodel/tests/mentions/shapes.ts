// JSON, Markdown, HTML, and Yjs read the four mention shapes consistently.
// Label-only mentions are unresolved; addresses are inert and never rendered.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import {
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  docSchema,
  fromHtml,
  fromMarkdown,
  readFull,
  refs,
  renderHtml,
  renderMarkdown,
  renderText,
  toHtml,
  toMarkdown,
  toText,
  validate,
  writeY,
} from "../../index.ts";
import type { Doc, Node } from "../../index.ts";
import type { Json } from "../../json.ts";
import { ANA, roomOf } from "../mentions.test.ts";

const AT = "ana@x.io";

/** `[name, id, email]`: id and address, id only (the normal form), address only, neither. */
function shapes(): [string, string | undefined, string | undefined][] {
  return [
    ["id and email", ANA, AT],
    ["id only", ANA, undefined],
    ["email only", undefined, AT],
    ["neither", undefined, undefined],
  ];
}

/** What a read keeps: `[refs.mentions, refs.mentionEmails]` while the mention is kept, `undefined` when it is not. */
export type Kept = [string[], string[]] | undefined;

function expected(id: string | undefined, email: string | undefined): Kept {
  if (id !== undefined) return [[id], []];
  if (email !== undefined) return [[], [email]];
  return [[], []];
}

function findMention(n: Node): Node | undefined {
  if (n.type === "mention") return n;
  for (const c of n.content) {
    const hit = findMention(c);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The doc's one mention as refs; with none, its label stays as text and nothing is a ref. */
function kept(d: Doc, how: string): Kept {
  const r = refs(d);
  if (findMention(d.root()) !== undefined) return [r.mentions, r.mentionEmails];
  expect([how, r.mentions.length === 0 && r.mentionEmails.length === 0]).toEqual([how, true]);
  // the label stays as text
  expect([how, toText(d).includes("Ana")]).toEqual([how, true]);
  return undefined;
}

function attrsJson(id: string | undefined, email: string | undefined): Json {
  return { id: id ?? null, email: email ?? null, label: "Ana" };
}

function fromJson(id: string | undefined, email: string | undefined): Kept {
  const m = { type: "mention", attrs: attrsJson(id, email) };
  const p = { type: "paragraph", attrs: { blockId: "mentionp03" }, content: [{ type: "text", text: "hi " }, m] };
  // every shape is valid
  const d = validate({ type: "doc", content: [p] });
  return kept(d, "json");
}

function fromMd(id: string | undefined, email: string | undefined): Kept {
  const parts: string[] = [];
  for (const [k, v] of [
    ["id", id],
    ["email", email],
  ] as const) {
    if (v !== undefined) parts.push(`${k}=${v}`);
  }
  const attrs = parts.length === 0 ? "" : `{${parts.join(" ")}}`;
  return kept(fromMarkdown(`hi :mention[Ana]${attrs} there\n`), "markdown");
}

function fromSpan(id: string | undefined, email: string | undefined): Kept {
  let data = "";
  for (const [k, v] of [
    ["id", id],
    ["email", email],
  ] as const) {
    if (v !== undefined) data += ` data-${k}="${v}"`;
  }
  return kept(fromHtml(`<p>hi <span class="os-mention"${data}>@Ana</span> there</p>`), "html");
}

/** The Yjs read: a kept mention is no damage; one without either reads as `@Ana`, lossy (as stored). */
function fromRoom(id: string | undefined, email: string | undefined): Kept {
  const attrs: [string, string][] = [];
  for (const [k, v] of [
    ["id", id],
    ["email", email],
    ["label", "Ana"],
  ] as const) {
    if (v !== undefined) attrs.push([k, v]);
  }
  const [, frag] = roomOf(attrs);
  const read = readFull(frag);
  const out = kept(read.doc, "yjs");
  if (out !== undefined) {
    expect(read.damage.isEmpty()).toBe(true);
  } else {
    expect(toText(read.doc)).toBe("hi @Ana there");
    expect(read.damage.lossy.has("mentionp02")).toBe(true);
  }
  return out;
}

type Reader = (id: string | undefined, email: string | undefined) => Kept;

const FORMATS: readonly [string, Reader][] = [
  ["json", fromJson],
  ["markdown", fromMd],
  ["html", fromSpan],
  ["yjs", fromRoom],
];

/** What every format keeps of one shape, by format name. */
export function readEveryFormat(id: string | undefined, email: string | undefined): [string, Kept][] {
  return FORMATS.map(([format, read]) => [format, read(id, email)]);
}

function inertDoc(label: string | undefined): Doc {
  const m = { type: "mention", attrs: { id: ANA, email: "bea@x.io", label: label ?? null } };
  const p = { type: "paragraph", attrs: { blockId: "mentionp02" }, content: [{ type: "text", text: "hi " }, m] };
  return validate({ type: "doc", content: [p] });
}

/** The mention's `[id, email]` as stored. */
function stored(d: Doc): [string | undefined, string | undefined] {
  const m = findMention(d.root());
  if (m === undefined) throw new Error(`no mention: ${JSON.stringify(d.toJson())}`);
  return [m.attrStr("id"), m.attrStr("email")];
}

/** No output shows Bea's address: `toText`, `toHtml` and markdown show the label, else "someone". */
function assertShows(d: Doc, name: string, how: string): void {
  const text = toText(d);
  const html = toHtml(d, HtmlOpts.default());
  const md = toMarkdown(d);
  expect([how, "text", text.includes(`@${name}`) && !text.includes("bea"), text]).toEqual([how, "text", true, text]);
  expect([how, "html", html.includes(`>@${name}<`) && !html.includes("bea"), html]).toEqual([how, "html", true, html]);
  expect([how, "markdown", !md.includes("email") && !md.includes("bea"), md]).toEqual([how, "markdown", true, md]);
}

/** Every `.ts` file under `dir`. */
const readText = (p: string): string => readFileSync(p, "utf8");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  for (let d = stack.pop(); d !== undefined; d = stack.pop()) {
    for (const e of readdirSync(d)) {
      const p = path.join(d, e);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (p.endsWith(".ts")) out.push(p);
    }
  }
  return out;
}

describe("mentions::shapes", () => {
  test("the_four_mention_shapes_read_the_same_in_every_format", () => {
    for (const [shape, id, email] of shapes()) {
      for (const [format, read] of FORMATS) {
        expect([`${shape} from ${format}`, read(id, email)]).toEqual([`${shape} from ${format}`, expected(id, email)]);
      }
    }
  });

  /**
   * Ana's id determines the person. JSON and Yjs retain Bea's address.
   * No renderer shows the address or uses it to identify her.
   */
  test("an_address_beside_an_id_is_inert_in_every_format", () => {
    for (const [label, name] of [
      [undefined, "someone"],
      ["Ana", "Ana"],
    ] as const) {
      const d = inertDoc(label);
      const y = new Y.Doc();
      const frag = y.getXmlFragment(FRAGMENT);
      writeY(frag, d);
      const read = readFull(frag);
      expect(read.damage.isEmpty()).toBe(true);
      const html = toHtml(d, HtmlOpts.default());
      const all: [string, Doc][] = [
        ["json", d.clone()],
        ["markdown", fromMarkdown(toMarkdown(d))],
        ["html", fromHtml(html)],
        ["yjs", read.doc],
      ];
      for (const [how, again] of all) {
        const r = refs(again);
        expect([how, r.mentions, r.mentionEmails]).toEqual([how, [ANA], []]);
        const keptEmail = how === "json" || how === "yjs" ? "bea@x.io" : undefined;
        expect([how, stored(again)]).toEqual([how, [ANA, keptEmail]]);
        assertShows(again, name, how);
      }
      expect(renderText(frag).includes(`@${name}`)).toBe(true);
      expect(renderHtml(frag, HtmlOpts.default()).includes("bea")).toBe(false);
      expect(renderMarkdown(frag, MarkdownOpts.default()).includes("bea")).toBe(false);
      expect(renderText(frag).includes("bea")).toBe(false);
    }
  });

  /** An id-less mention without a label shows "unknown user", never its address or the address's local part. */
  test("an_id_less_mention_never_shows_its_address", () => {
    const m = { type: "mention", attrs: { email: "bea@x.io" } };
    const d = validate({ type: "doc", content: [{ type: "paragraph", content: [m] }] });
    expect(toText(d)).toBe("@unknown user");
    const html = toHtml(d, HtmlOpts.default());
    expect(html.includes(">@unknown user<") && !html.includes("bea")).toBe(true);
    expect(toMarkdown(d).includes("bea")).toBe(false);
  });

  /**
   * Required-attribute checks use `NodeSpec.missingRequired`, the corresponding mark check, or `hasRequired`.
   * Only `schema.ts` reads the `required` and `requiredWithout` flags.
   */
  test("only_schema_rs_reads_the_required_flags", () => {
    const src = path.join(import.meta.dir, "..", "..");
    const flag = /\.required\b|requiredWithout/u;
    const testsDir = path.join(src, "tests") + path.sep;
    const files = tsFiles(src).filter((p) => !p.startsWith(testsDir));
    const schemaFile = path.join(src, "schema.ts");
    const schemaTests = path.join(src, "schema.test.ts");
    // the scan finds the flags where they are read
    expect(flag.test(readText(schemaFile))).toBe(true);
    const hits = files
      .filter((p) => p !== schemaFile && p !== schemaTests)
      .flatMap((p) =>
        readText(p)
          .split("\n")
          .filter((l) => flag.test(l))
          .map((l) => `${p}: ${l}`),
      );
    // call NodeSpec.missingRequired / hasRequired instead
    expect(hits).toEqual([]);
    const calls = (p: string): boolean => readText(p).includes("missingRequired(") || readText(p).includes("hasRequired()");
    const sites = ["validate.ts", "repair.ts", "yjs/damage.ts", "yjs/held.ts", "repair/fill.ts", "ops/tree.ts"];
    const more = ["html/read/own.ts", "markdown/read/nodes.ts"];
    for (const site of [...sites, ...more]) {
      expect([site, calls(path.join(src, site))]).toEqual([site, true]);
    }
  });

  /** No attr is `requiredWithout` another; label-only mentions are valid.
   * `stripOnWrite` appears only on `mention.email`. */
  test("no_attr_is_required_without_another_and_only_mention_email_strips", () => {
    const s = docSchema();
    const nodeAttrs = s.nodes.flatMap((n) => n.attrs.map((a) => [n.name, a] as const));
    const markAttrs = s.marks.flatMap((m) => m.attrs.map((a) => [m.name, a] as const));
    const pairs = [...nodeAttrs, ...markAttrs].flatMap(([o, a]) => {
      const w = a.requiredWithout;
      return w === undefined ? [] : [[o, a.name, w]];
    });
    expect(pairs).toEqual([]);
    const strips = nodeAttrs.filter(([, a]) => a.stripOnWrite).map(([o, a]) => [o, a.name]);
    expect(strips).toEqual([["mention", "email"]]);
    const m = s.node("mention");
    if (m === undefined) throw new Error("mention");
    // label only is valid
    expect(m[1].missingRequired({})).toBeUndefined();
  });
});
