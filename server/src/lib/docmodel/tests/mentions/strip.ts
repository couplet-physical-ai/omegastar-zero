// STRIP (overseer ruling): no mention stores or shows an address. `normalizeMentions` is the one write and derive
// rule and renderers drop `email` from old content.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  People,
  fromHtml,
  fromMarkdown,
  mentionAddresses,
  normalizeMentions,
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
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import { ANA } from "../mentions.test.ts";

const BEA = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";

/** `People` from `[address, id]` pairs and the addresses any person row holds. */
export function people(ids: readonly (readonly [string, string])[], known: readonly string[]): People {
  return { ids: new Map(ids.map(([a, i]) => [a, i])), known: new Set(known) };
}

function walk(n: Node, out: Node[]): void {
  out.push(n);
  for (const c of n.content) walk(c, out);
}

function nodes(d: Doc): Node[] {
  const out: Node[] = [];
  walk(d.root(), out);
  return out;
}

/** True when no node in `d` holds an `email` value (null is the stored default). */
export function noEmailAttr(d: Doc): boolean {
  return nodes(d).every((n) => {
    const v = json.get(n.attrs, "email");
    return v === undefined || v === null;
  });
}

/** Rust regex `[\w.+-]+@[\w-]+\.[\w.-]+` (Unicode `\w`: alphabetic, marks, decimal digits, connector punctuation). */
const ADDRESS = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}.+-]+@[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}-]+\.[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}.-]+/u;

/** An address (`x@y.z`) anywhere in `s`: what no mention may put into any output. */
function showsAddress(s: string): boolean {
  return ADDRESS.test(s);
}

function doc(kids: Json[]): Doc {
  const p = { type: "paragraph", attrs: { blockId: "stripp0001" }, content: kids };
  return validate({ type: "doc", content: [p] });
}

function m(id: string | undefined, email: string | undefined, label: string | undefined): Json {
  return { type: "mention", attrs: { id: id ?? null, email: email ?? null, label: label ?? null } };
}

/** Old content: mention shapes with addresses, with or without labels. */
function oldContent(): Doc {
  return doc([
    m(ANA, "ana@x.io", "Ana"),
    m(ANA, "ana@x.io", undefined),
    m(undefined, "bea@x.io", "Bea"),
    m(undefined, "zed@x.io", undefined),
  ]);
}

function everyOutput(d: Doc): [string, string][] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  writeY(frag, d);
  return [
    ["html", toHtml(d, HtmlOpts.default())],
    ["markdown", toMarkdown(d)],
    ["text", toText(d)],
    ["render_html", renderHtml(frag, HtmlOpts.default())],
    ["render_markdown", renderMarkdown(frag, MarkdownOpts.default())],
    ["render_text", renderText(frag)],
  ];
}

function link(text: string, href: string, bold: boolean): Json {
  const marks: Json[] = [{ type: "link", attrs: { href } }];
  if (bold) marks.unshift({ type: "bold" });
  return { type: "text", text, marks };
}

function txt(t: string): Json {
  return { type: "text", text: t };
}

describe("mentions::strip", () => {
  /** The checker the rows below rely on finds an address in every form a renderer could leak one. */
  test("the_address_check_catches_a_leaked_address", () => {
    for (const leak of ['data-email="ana@x.io"', "{email=ana@x.io}", "@zed@x.io", "<b>ana@x.io</b>", "@Ana@x.io"]) {
      expect([leak, showsAddress(leak)]).toEqual([leak, true]);
    }
    for (const clean of ["@Ana", ">@unknown user<", ":mention[Bea]{id=0190a8f2}", "a @ b", "@Ana@someone@Bea"]) {
      expect([clean, showsAddress(clean)]).toEqual([clean, false]);
    }
  });

  /** Old content still holding emails renders no address in HTML, markdown or text, from a doc or from a room. */
  test("old_content_with_emails_renders_no_address_anywhere", () => {
    for (const [how, out] of everyOutput(oldContent())) {
      expect([how, out, !showsAddress(out) && !out.includes("zed") && !out.includes("email")]).toEqual([
        how,
        out,
        true,
      ]);
    }
    expect(toText(oldContent())).toBe("@Ana@someone@Bea@unknown user");
  });

  /** A write keeps ids, stamps the one holder of an id-less address, stores no email and shows no address. */
  test("a_write_stores_no_email_and_keeps_or_stamps_ids", () => {
    const stored = normalizeMentions(
      oldContent(),
      people(
        [
          ["bea@x.io", BEA],
          ["ana@x.io", BEA],
        ],
        [],
      ),
    );
    if (stored === undefined) throw new Error("emails go");
    expect(noEmailAttr(stored)).toBe(true);
    const kids = stored.blocks()[0]?.content ?? [];
    // an id is never restamped
    expect(kids.map((n) => n.attrStr("id"))).toEqual([ANA, ANA, BEA, undefined]);
    // an unresolved address keeps its label only
    expect(kids.map((n) => n.attrStr("label"))).toEqual(["Ana", undefined, "Bea", undefined]);
    expect(() => validate(stored.toJson())).not.toThrow();
    expect(normalizeMentions(stored, People.default())).toBeUndefined();
    for (const [how, out] of everyOutput(stored)) {
      expect([how, out, showsAddress(out)]).toEqual([how, out, false]);
    }
    expect(refs(stored).mentionEmails).toEqual([]);
  });

  /** A label that spells the dropped address (or is its local part as written) goes with it; a name stays. */
  test("a_label_spelling_the_address_goes_with_it", () => {
    const cases: [string, string | undefined][] = [
      ["ana@x.io", undefined],
      ["Ana <ana@x.io>", undefined],
      ["ana", undefined],
      ["@ana", undefined],
      ["Ana", "Ana"],
    ];
    for (const [label, want] of cases) {
      const d = normalizeMentions(doc([m(undefined, "ana@x.io", label)]), People.default());
      if (d === undefined) throw new Error(`${label}: email goes`);
      expect([label, d.blocks()[0]?.content[0]?.attrStr("label")]).toEqual([label, want]);
    }
  });

  /**
   * docs-qa F3: an address spelled in a label goes whatever the email field, at any token boundary (spaces, commas,
   * semicolons, `<>`, `()`, quotes); the id stays. Labels without an address stay.
   */
  test("a_label_holding_an_address_goes_with_or_without_an_email", () => {
    const gone = ["a@x.io", "mail a@x.io", "a@x.io,b@y.io", "x;a@x.io", "Ana <a@x.io>", "Ana (a@x.io)", '"a@x.io"'];
    for (const [label, id] of gone.flatMap((l) => [
      [l, undefined],
      [l, ANA],
    ] as const)) {
      const d = normalizeMentions(doc([m(id, undefined, label)]), People.default());
      const n = d?.blocks()[0]?.content[0];
      expect([label, id, n === undefined ? undefined : [n.attrStr("id"), n.attrStr("label")]]).toEqual([
        label,
        id,
        [id, undefined],
      ]);
    }
    for (const label of ["Ana", "@Ana", "Ana @ home", "R. Ruiz"]) {
      const d = normalizeMentions(doc([m(ANA, undefined, label)]), People.default());
      expect([label, d]).toEqual([label, undefined]);
    }
  });

  /**
   * ACC-F3: A `mailto:` to a person's address loses its link.
   * This applies to the active holder and to known people in other states.
   * The text stays plain, never a mention, because a link does not notify anyone.
   * Other addresses, such as shared mailboxes, stay linked.
   */
  test("mailto_links_to_people_become_plain_text_and_others_stay_links", () => {
    const d = doc([
      link("Ana ", "mailto:Ana@X.io", false),
      link("Ruiz", "mailto:ana@x.io", true),
      txt(", "),
      link("Old Bob", "mailto:bob@x.io", false),
      txt(", "),
      link("team", "mailto:team@x.io?subject=hi", false),
    ]);
    const ps = people([["ana@x.io", ANA]], ["ana@x.io", "bob@x.io"]);
    const out = normalizeMentions(d, ps);
    if (out === undefined) throw new Error("changed");
    const kids = out.blocks()[0]?.content ?? [];
    const marks = (i: number): string[] => (kids[i]?.marks ?? []).map((x) => x.type);
    // no mention
    expect(kids.every((n) => n.type === "text")).toBe(true);
    expect(toText(out)).toBe("Ana Ruiz, Old Bob, team");
    expect([marks(0), marks(1), marks(3), marks(5)]).toEqual([[], ["bold"], [], ["link"]]);
    expect(!JSON.stringify(out.toJson()).includes("ana@") && refs(out).mentions.length === 0).toBe(true);
    expect(() => validate(out.toJson())).not.toThrow();
    expect(normalizeMentions(out, ps)).toBeUndefined();
  });

  /** The lookup list: id-less addresses and mailto targets, trimmed, lower case, once; never an id's address. */
  test("mention_addresses_lists_what_a_write_looks_up_once", () => {
    const d = doc([
      m(ANA, "ana@x.io", undefined),
      m(undefined, " Bea@X.io ", undefined),
      m(undefined, "bea@x.io", undefined),
      link("Cal", "mailto:CAL@x.io?cc=dan@x.io", false),
      link("nobody", "mailto:", false),
    ]);
    expect(mentionAddresses(d)).toEqual(["bea@x.io", "cal@x.io"]);
  });

  /** An unresolved mention with nothing left (no id, label or email) stays a mention through markdown, HTML and Yjs. */
  test("an_empty_unresolved_mention_survives_every_format", () => {
    const d = normalizeMentions(doc([m(undefined, "zed@x.io", undefined)]), People.default());
    if (d === undefined) throw new Error("the email goes");
    const md = toMarkdown(d);
    expect(md.includes(":mention[]")).toBe(true);
    const html = toHtml(d, HtmlOpts.default());
    for (const [how, back] of [
      ["markdown", fromMarkdown(md)],
      ["html", fromHtml(html)],
    ] as const) {
      const kept = nodes(back).some((n) => n.type === "mention");
      expect([how, kept && toText(back) === "@unknown user"]).toEqual([how, true]);
    }
  });
});
