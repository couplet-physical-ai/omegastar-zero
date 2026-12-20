// Markdown writes mentions with an id and label as `@[Name](person:<uuid>)`, then reads them back as mention nodes.
// It also reads the `:mention[Name]{id=…}` directive and rich-text export form `[@Name](person:…)`.
import { describe, expect, test } from "bun:test";
import { fromMarkdown, mentions, toMarkdown, validate } from "../../index.ts";
import type { Doc, Node, PersonId } from "../../index.ts";
import type { Json } from "../../json.ts";
import { ANA } from "../mentions.test.ts";

const BEA = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";

type Found = [string | undefined, string | undefined][];

function found(d: Doc): Found {
  const out: Found = [];
  const stack: Node[] = [d.root()];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n.type === "mention") out.push([n.attrStr("id"), n.attrStr("label")]);
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

function one(id: string | undefined, label: string): Found {
  return [[id, label]];
}

function page(kids: Json[]): Doc {
  return validate({ type: "doc", content: [{ type: "paragraph", content: kids }] });
}

function mention(id: string | null, label: string): Json {
  return { type: "mention", attrs: { id, label } };
}

describe("mentions::markup", () => {
  test("a_mention_is_written_as_the_shared_markup", () => {
    const d = page([{ type: "text", text: "ask " }, mention(ANA, "Ana Ruiz")]);
    expect(toMarkdown(d).trimEnd()).toBe(`ask @[Ana Ruiz](person:${ANA})`);
  });

  test("the_shared_markup_reads_back_as_the_same_mention", () => {
    const d = page([mention(ANA, "Ana Ruiz")]);
    const again = fromMarkdown(toMarkdown(d));
    expect(found(again)).toEqual(one(ANA, "Ana Ruiz"));
    expect(found(fromMarkdown(toMarkdown(again)))).toEqual(one(ANA, "Ana Ruiz"));
  });

  test("the_older_directive_and_the_export_form_read_as_the_same_mention", () => {
    for (const md of [
      `:mention[Ana Ruiz]{id=${ANA}}`,
      `@[Ana Ruiz](person:${ANA})`,
      `[@Ana Ruiz](person:${ANA})`,
      `@[Ana Ruiz](person:${ANA.toUpperCase()})`,
    ]) {
      const d = fromMarkdown(md);
      expect([md, found(d)]).toEqual([md, one(ANA, "Ana Ruiz")]);
      expect([md, toMarkdown(d).trimEnd()]).toEqual([md, `@[Ana Ruiz](person:${ANA})`]);
    }
  });

  test("brackets_and_backslashes_in_a_name_are_escaped_and_read_back", () => {
    const d = page([mention(ANA, String.raw`A]na\B`)]);
    const md = toMarkdown(d);
    expect(md.trimEnd()).toBe(String.raw`@[A\]na\\B](person:` + `${ANA})`);
    expect(found(fromMarkdown(md))).toEqual(one(ANA, String.raw`A]na\B`));
  });

  test("a_mention_without_a_name_keeps_the_directive", () => {
    const d = page([{ type: "mention", attrs: { id: ANA } }]);
    const md = toMarkdown(d);
    expect(md.startsWith(":mention")).toBe(true);
    expect(found(fromMarkdown(md))[0]?.[0]).toBe(ANA);
  });

  test("a_name_over_two_lines_keeps_the_directive", () => {
    const d = page([mention(ANA, "Ana\nRuiz")]);
    const md = toMarkdown(d);
    expect(md.startsWith(":mention[")).toBe(true);
    expect(found(fromMarkdown(md))).toEqual(one(ANA, "Ana\nRuiz"));
  });

  test("other_links_stay_links_or_text", () => {
    for (const md of [
      `@[Plan](doc:${ANA})`,
      `@[](person:${ANA})`,
      "@[Ana](person:not-an-id)",
      `@[Ana](Person:${ANA})`,
      `[Ana](person:${ANA})`,
      `\`@[Ana](person:${ANA})\``,
      String.raw`\@[Ana](person:` + `${ANA})`,
      `@[Ana\nRuiz](person:${ANA})`,
      `@[Ana](person:${ANA}`,
    ]) {
      expect([md, found(fromMarkdown(md))]).toEqual([md, []]);
    }
  });

  test("a_mention_sits_inside_a_line_of_text", () => {
    const d = fromMarkdown(`hi @[Ana](person:${ANA}) and @[Bea](person:${BEA}).`);
    expect(found(d)).toEqual([...one(ANA, "Ana"), ...one(BEA, "Bea")]);
    expect(toMarkdown(d).trimEnd()).toBe(`hi @[Ana](person:${ANA}) and @[Bea](person:${BEA}).`);
  });

  test("mentions_lists_each_person_once_in_document_order", () => {
    const d = page([mention(BEA, "Bea"), mention(null, "Nobody"), mention(ANA, "Ana"), mention(BEA, "Bea again")]);
    const want: PersonId[] = [BEA, ANA];
    expect(mentions(d)).toEqual(want);
    expect(mentions(page([{ type: "text", text: "x" }]))).toEqual([]);
  });
});
