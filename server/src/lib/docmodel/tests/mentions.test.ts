// Mentions identify people by id, not address. `normalizeMentions` stamps caller-resolved ids onto id-less mentions
// and removes all email addresses. Renderers never show an address.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  BlockOp,
  Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  Node,
  PERSON_ID_PATTERN,
  PageRead,
  applyOps,
  docSchema,
  fromHtml,
  fromMarkdown,
  nameMentions,
  normalizeMentions,
  readFull,
  refs,
  toHtml,
  toMarkdown,
  toMarkdownWith,
  toText,
  validate,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json } from "../json.ts";

export const ANA = "0190a8f2-7c1d-7a3b-9c2e-0123456789ab";

function mention(id: string | null, email: string): Json {
  return { type: "mention", attrs: { id, email, label: "Name" } };
}

/** Ana by id and address, Bea and Cal by address only, Ana again. */
function page(): Doc {
  const kids = [mention(ANA, "ana@x.io"), mention(null, "bea@x.io"), mention(null, "cal@x.io"), mention(ANA, "ana@x.io")];
  const p = { type: "paragraph", attrs: { blockId: "mentionp01" }, content: kids };
  return validate({ type: "doc", content: [p] });
}

/** A room whose one paragraph holds a mention with `attrs` as written (old content, or a peer), then " there". */
export function roomOf(attrs: readonly (readonly [string, string])[]): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const p = new Y.XmlElement("paragraph");
    frag.push([p]);
    p.setAttribute("blockId", "mentionp02");
    p.push([new Y.XmlText("hi ")]);
    const m = new Y.XmlElement("mention");
    p.push([m]);
    for (const [k, v] of attrs) m.setAttribute(k, v);
    p.push([new Y.XmlText(" there")]);
  });
  return [y, frag];
}

// The helper modules hold tests too; they import from this file, so they load once it has evaluated.
const strip = await import("./mentions/strip.ts");
const { people } = strip;
const shapes = await import("./mentions/shapes.ts");
await import("./mentions/markup.ts");

function idsOf(d: Doc): (string | undefined)[] {
  const p = d.blocks()[0];
  if (p === undefined) throw new Error("no block");
  return p.content.map((m) => m.attrStr("id"));
}

function names(pairs: readonly (readonly [string, string])[]): Map<string, string> {
  return new Map(pairs.map(([k, v]) => [k, v]));
}

function labels(d: Doc): (string | undefined)[] {
  return (d.blocks()[0]?.content ?? []).map((m) => m.attrStr("label"));
}

const spec = (node: string) => {
  const a = docSchema().node(node)?.[1].attr("id");
  if (a === undefined) throw new Error(node);
  return a;
};

function theMention(d: Doc): Node | undefined {
  return d.blocks()[0]?.content.find((m) => m.type === "mention")?.clone();
}

function roomWith(id: string): [Y.Doc, Y.XmlFragment] {
  return roomOf([
    ["id", id],
    ["email", "ana@x.io"],
  ]);
}

function oneMention(id: string): Json {
  const p = { type: "paragraph", attrs: { blockId: "mentionp02" }, content: [mention(id, "ana@x.io")] };
  return { type: "doc", content: [p] };
}

const label = (d: Doc): string | undefined => d.blocks()[0]?.content[1]?.attrStr("label");

function storedWith(id: string): PageRead {
  const [, frag] = roomWith(id);
  return readFull(frag);
}

const m = (id: string | null, labelText: string): Json => ({
  type: "mention",
  attrs: { id, email: "x@x.io", label: labelText },
});

describe("mentions::tests", () => {
  const BEA = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";
  const CAL = "0190a8f2-7c1d-7a3b-9c2e-0123456789ef";

  test("refs_lists_mention_ids_and_id_less_addresses_apart", () => {
    const r = refs(page());
    // ids only; a mention with an id and an address lists its id
    expect(r.mentions).toEqual([ANA]);
    // id-less, as written
    expect(r.mentionEmails).toEqual(["bea@x.io", "cal@x.io"]);
    const wire = JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
    expect(wire.mentionEmails).toEqual(["bea@x.io", "cal@x.io"]);
  });

  test("normalizing_stamps_id_less_mentions_once_never_restamps_and_drops_every_email", () => {
    const ps = people(
      [
        ["ana@x.io", BEA],
        ["bea@x.io", BEA],
        ["cal@x.io", CAL],
        ["x@x.io", "nope"],
      ],
      [],
    );
    const stamped = normalizeMentions(page(), ps);
    if (stamped === undefined) throw new Error("Bea and Cal get ids");
    // Ana keeps her id although the map has her address
    expect(idsOf(stamped)).toEqual([ANA, BEA, CAL, ANA]);
    expect(normalizeMentions(stamped, ps)).toBeUndefined();
    expect(() => validate(stamped.toJson())).not.toThrow();
    const r = refs(stamped);
    expect([r.mentions, r.mentionEmails]).toEqual([[ANA, BEA, CAL], []]);
    expect(label(stamped)).toBe("Name");
    expect(strip.noEmailAttr(stamped)).toBe(true);
    const none = people([["zed@x.io", CAL]], []);
    const kept = normalizeMentions(page(), none);
    if (kept === undefined) throw new Error("emails go");
    expect(idsOf(kept)).toEqual([ANA, undefined, undefined, ANA]);
    // an unmatched address goes
    expect(strip.noEmailAttr(kept) && refs(kept).mentionEmails.length === 0).toBe(true);
  });

  /** An agent writes the address only; once stamped, a re-read shows the id form, and markdown keeps the id. */
  test("a_stamped_mention_keeps_its_id_through_markdown", () => {
    const written = fromMarkdown(":mention[Bea]{email=bea@x.io}\n");
    expect(refs(written).mentionEmails).toEqual(["bea@x.io"]);
    const stored = normalizeMentions(written, people([["bea@x.io", BEA]], []));
    if (stored === undefined) throw new Error("stamped");
    const md = toMarkdown(stored);
    expect(md.includes(`@[Bea](person:${BEA})`) && !md.includes("email") && !md.includes("bea@")).toBe(true);
    for (const again of [fromMarkdown(md), fromMarkdown(toMarkdownWith(stored, MarkdownOpts.default()))]) {
      expect(refs(again).mentions).toEqual([BEA]);
      expect(refs(again).mentionEmails).toEqual([]);
    }
  });

  /** Neither id nor email (label only): a valid, unresolved mention in every format, shown as `@Ana`. */
  test("a_mention_with_neither_id_nor_email_is_an_unresolved_mention", () => {
    for (const [format, kept] of shapes.readEveryFormat(undefined, undefined)) {
      expect([format, kept]).toEqual([format, [[], []]]);
    }
    const mentionNode = { type: "mention", attrs: { label: "Ana" } };
    const d = validate({ type: "doc", content: [{ type: "paragraph", content: [mentionNode] }] });
    expect(toText(d)).toBe("@Ana");
    const [, frag] = roomOf([["label", "Ana"]]);
    expect(toText(readFull(frag).doc)).toBe("hi @Ana there");
    expect(toText(fromHtml('<p>hi <span class="os-mention">@Ana</span> there</p>'))).toBe("hi @Ana there");
  });

  const UPPER = "0190A8F2-7C1D-7A3B-9C2E-0123456789AB";
  const MIXED = "0190a8F2-7c1D-7A3b-9c2E-0123456789aB";

  /** One stored form: a person uuid of any case from any input is kept lowercase, and the stored body re-validates. */
  test("person_ids_of_any_case_are_stored_lowercase_from_every_input", () => {
    for (const given of [UPPER, MIXED]) {
      const d = validate(oneMention(given));
      expect(refs(d).mentions).toEqual([ANA]);
      const again = validate(d.toJson());
      // read back and re-validated unchanged
      expect(json.eq(again.toJson(), d.toJson())).toBe(true);
      const md = fromMarkdown(`:mention[Ana]{id=${given} email=ana@x.io}\n`);
      expect(refs(md).mentions).toEqual([ANA]);
      const span = `<p><span class="os-mention" data-id="${given}" data-email="ana@x.io">@Ana</span></p>`;
      expect(refs(fromHtml(span)).mentions).toEqual([ANA]);
      const read = storedWith(given);
      expect(refs(read.doc).mentions).toEqual([ANA]);
      // a lowered stored id is reported
      expect(read.damage.attrFixes.has("mentionp02")).toBe(true);
      const stamped = normalizeMentions(
        fromMarkdown(":mention[Bea]{email=bea@x.io}\n"),
        people([["bea@x.io", given]], []),
      );
      if (stamped === undefined) throw new Error("stamped");
      expect(refs(stamped).mentions).toEqual([ANA]);
    }
    // a lowercase id is already canonical
    expect(storedWith(ANA).damage.attrFixes.size).toBe(0);
  });

  /** Anything that is not a 36-character uuid is no person id: readers drop it, a JSON write is refused. */
  test("ids_that_are_not_uuids_read_as_absent_and_are_refused_on_json_writes", () => {
    const uuid37 = `${ANA}0`;
    for (const given of [`person:${ANA}`, "ana@x.io", uuid37, ""]) {
      const md = fromMarkdown(`:mention[Ana]{id="${given}" email=ana@x.io}\n`);
      const r = refs(md);
      expect([given, r.mentions, r.mentionEmails]).toEqual([given, [], ["ana@x.io"]]);
      const read = storedWith(given);
      expect(refs(read.doc).mentionEmails).toEqual(["ana@x.io"]);
      let err: unknown;
      try {
        validate(oneMention(given));
      } catch (e) {
        err = e;
      }
      if (err === undefined) throw new Error(`${given} accepted`);
      expect((JSON.parse(JSON.stringify(err)) as { code: string }).code).toBe("bad_attr");
    }
  });

  /** The crate's person-id rule is schema.json's `mention.id` pattern; `entityLink.id` has its own spec. */
  test("person_id_pattern_is_the_schema_mention_id_pattern", () => {
    const pattern = (node: string): string | undefined => spec(node).regex?.source;
    expect([pattern("mention"), spec("mention").lowercase]).toEqual([PERSON_ID_PATTERN, true]);
    expect(spec("mention").maxLength).toBe(36);
    // entityLink ids are not person ids
    expect(pattern("entityLink")).not.toBe(PERSON_ID_PATTERN);
    expect(spec("entityLink").lowercase).toBe(false);
  });

  /**
   * A socket client writes an upper-case person id directly into the room. The read lowercases and reports it
   * without refusing; derivation continues reading the page.
   */
  test("yjs_read_lowercases_an_upper_case_mention_id", () => {
    const read = storedWith(UPPER);
    expect(theMention(read.doc)?.attrStr("id")).toBe(ANA);
    const why = read.damage.attrFixes.get("mentionp02") ?? "";
    expect(why.includes("lowered")).toBe(true);
    // linked by its lowercase id
    expect(refs(read.doc).mentions).toEqual([ANA]);
    // the read page validates
    expect(() => validate(read.doc.toJson())).not.toThrow();
  });

  /** Mention casing is a quiet fix, never damage: what derive stores as damage, ops and reads all see a clean page. */
  test("an_upper_case_mention_id_is_a_quiet_fix_not_damage", () => {
    const [y, frag] = roomWith(UPPER);
    const before = Y.encodeStateVector(y);
    const read = readFull(frag);
    const d = read.damage;
    expect(d.isEmpty() && d.elements === 0 && d.attrsReset === 0).toBe(true);
    expect(d.unreadable.size === 0 && d.lossy.size === 0 && d.unknown.length === 0 && d.cut === undefined).toBe(true);
    // a read writes nothing
    expect(Y.encodeStateVector(y)).toEqual(before);
    const ops: Json[] = [
      { op: "replace_text", block_id: "mentionp02", find: "there", replace: "here" },
      { op: "set_attrs", block_id: "mentionp02", attrs: { textAlign: "center" } },
    ];
    for (const raw of ops) {
      const op = BlockOp.fromJson(raw);
      const [, f] = roomWith(UPPER);
      expect(() => applyOps(f, [op])).not.toThrow();
    }
  });

  const DAN = "0190a8f2-7c1d-7a3b-9c2e-0123456789aa";

  /** Ana and Bea by id, Dan by an id the map lacks, Cal by address only; each labelled as stored. */
  function labelledPage(): Doc {
    const kids = [m(ANA, "Old Ana"), m(BEA, "Bea"), m(DAN, "Dan"), m(null, "Cal")];
    const p = { type: "paragraph", attrs: { blockId: "mentionp04" }, content: kids };
    return validate({ type: "doc", content: [p] });
  }

  /**
   * A read copy shows current names: a renamed person everywhere; an unknown id, an empty name and an id-less
   * mention keep their labels; the input is never changed.
   */
  test("name_mentions_shows_current_names_on_a_read_copy", () => {
    const d = labelledPage();
    const before = d.toJson();
    const map = names([
      [ANA, "Ana Ruiz"],
      [BEA, ""],
      [CAL, "Not Cal"],
    ]);
    const named = nameMentions(d, map);
    if (named === undefined) throw new Error("Ana is renamed");
    // unknown id, empty name and id-less mention keep their labels
    expect(labels(named)).toEqual(["Ana Ruiz", "Bea", "Dan", "Cal"]);
    expect(toText(named).includes("@Ana Ruiz") && !toText(named).includes("Old Ana")).toBe(true);
    expect(toMarkdown(named).includes("@[Ana Ruiz](person:")).toBe(true);
    expect(toHtml(named, HtmlOpts.default()).includes(">@Ana Ruiz<")).toBe(true);
    // the input doc is unchanged
    expect(json.eq(d.toJson(), before)).toBe(true);
    // nothing left to change
    expect(nameMentions(named, map)).toBeUndefined();
    expect(nameMentions(d, new Map())).toBeUndefined();
  });

  /** A name past the label's 200 UTF-16 units is cut at a char boundary, so the copy still validates. */
  test("a_long_name_is_cut_to_the_label_limit", () => {
    const long = `a${"\u{1d49c}".repeat(299)}`;
    expect(Array.from(long).length).toBe(300);
    const named = nameMentions(labelledPage(), names([[ANA, long]]));
    if (named === undefined) throw new Error("renamed");
    const firstLabel = labels(named)[0] ?? "";
    // a surrogate pair is never split
    expect([firstLabel.length, Array.from(firstLabel).length]).toEqual([199, 100]);
    expect(long.startsWith(firstLabel)).toBe(true);
    expect(() => validate(named.toJson())).not.toThrow();
  });
});
