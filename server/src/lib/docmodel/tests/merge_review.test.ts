// Regression cases for write-back and the Markdown reader, each based on a concrete failure input.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  MarkdownOpts,
  type Node,
  fromMarkdown,
  fromMarkdownOnto,
  readY,
  refs,
  toMarkdownWith,
  validate,
  writeY,
} from "../index.ts";
import type { Json } from "../index.ts";
import * as json from "../json.ts";
import { Clock } from "./cpu_time/mod.ts";

function t(s: string): Json {
  return { type: "text", text: s };
}

function doc(v: Json): Doc {
  return validate(v);
}

function para(i: number): Json {
  return {
    type: "paragraph",
    attrs: { blockId: `p${String(i).padStart(9, "0")}` },
    content: [t(`Paragraph ${i} with `), { type: "text", text: "bold", marks: [{ type: "bold" }] }, t(" text.")],
  };
}

function p(id: string, c: Json): Json {
  return { type: "paragraph", attrs: { blockId: id }, content: c };
}

/** Rust `replacen(from, to, 1)` (no `$` patterns). */
function replacen(s: string, from: string, to: string): string {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
}

/** serde_json of a node or document (sorted keys, `50` and `50.0` apart): equal exactly when Rust's `==` holds. */
function j(d: Doc | Node | readonly Node[] | undefined): string | undefined {
  if (d === undefined) return undefined;
  if (Array.isArray(d)) return json.stringify(d.map((n: Node) => n.toJSON()));
  return json.stringify((d as Doc | Node).toJSON());
}

function md(d: Doc): string {
  return toMarkdownWith(d, { ...MarkdownOpts.default(), blockIds: true });
}

function write(y: Y.Doc, f: Y.XmlFragment, d: Doc): void {
  y.transact(() => writeY(f, d));
}

function load(v: Json): [Y.Doc, Y.XmlFragment, Doc] {
  const d = doc(v);
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  write(y, f, d);
  const read = readY(f);
  return [y, f, read];
}

/** yrs `format!("{:?}", branch.id())`: the type's item id. Only compared with itself. */
function yid(x: Y.AbstractType<any>): string {
  // oxlint-disable-next-line no-underscore-dangle -- Yjs exposes the item id only through _item
  const item = x._item;
  return item === null ? "root" : `<${item.id.client}#${item.id.clock}>`;
}

/** The Yjs element id of each top-level block, by block id. */
function elements(f: Y.XmlFragment): [string, string][] {
  const ids = readY(f)
    .blocks()
    .map((b) => b.blockId() ?? "");
  const els = f.toArray().map((c) => yid(c));
  const n = Math.min(ids.length, els.length);
  const out: [string, string][] = [];
  for (let i = 0; i < n; i++) out.push([ids[i] as string, els[i] as string]);
  return out;
}

const MARKER = "\u{10FFFD}";

function puaBmp(): string {
  const out: string[] = [];
  for (let c = 0xe000; c < 0xf900; c++) out.push(String.fromCodePoint(c));
  return out.join("");
}

function tablePage(): Json {
  const cell = (id: string, s: string): Json => ({ type: "tableCell", content: [p(id, [t(s)])] });
  const head = (id: string, s: string): Json => ({ type: "tableHeader", content: [p(id, [t(s)])] });
  return {
    type: "doc",
    content: [
      p("intro00001", [t("intro")]),
      {
        type: "table",
        attrs: { blockId: "table00001" },
        content: [
          { type: "tableRow", content: [head("headp00001", "Name"), head("headp00002", "Value")] },
          { type: "tableRow", content: [cell("cellp00001", "Alpha"), cell("cellp00002", "Beta")] },
        ],
      },
    ],
  };
}

const link = (i: number): Json => {
  const href = `https://example.com/some/long/path/${i % 40_000}`;
  return { type: "paragraph", content: [{ type: "text", text: "l", marks: [{ type: "link", attrs: { href } }] }] };
};

const row = (x: Doc): Node | undefined => x.blocks()[0]?.content[2500];

const cell = (s: string): Json => ({ type: "tableCell", content: [{ type: "paragraph", content: [t(s)] }] });

const el = (v: [string, string][], id: string): string | undefined => v.find(([b]) => b === id)?.[1];

const copy = (m: string): string => m.split("\n\n")[0] ?? "";

describe("tests", () => {
  test("finding5_private_use_characters_everywhere_round_trip", () => {
    const bmp = puaBmp();
    const tricky = `${MARKER}0${MARKER} '${MARKER}1${MARKER}' ${MARKER}12${MARKER}x${MARKER}`;
    const linkMark = {
      type: "text",
      text: tricky,
      marks: [{ type: "link", attrs: { href: `https://x.io/${MARKER}0${MARKER}` } }],
    };
    const mention = { type: "mention", attrs: { id: "019a8f2e-7c1d-7a3b-9c2e-0123456789ac", label: tricky } };
    const d = doc({
      type: "doc",
      content: [
        p("puabmp0001", [t(bmp)]),
        p("puamark001", [t(tricky), linkMark, mention]),
        { type: "panel", attrs: { blockId: "panel00001", kind: "tip" }, content: [p("ppara00001", [t(bmp)])] },
        { type: "expand", attrs: { blockId: "expand0001", title: tricky }, content: [p("epara00001", [t("x")])] },
        { type: "codeBlock", attrs: { blockId: "code000001", language: "js" }, content: [t(`${tricky}\n${bmp}`)] },
        {
          type: "image",
          attrs: { blockId: "image00001", src: "https://x.io/a.png", alt: tricky, caption: tricky },
        },
      ],
    });
    const m = md(d);
    expect(j(fromMarkdown(m)), "every block, directive and id reads back").toBe(j(d));
    const next = fromMarkdownOnto(d, replacen(m, "x\n", "y\n"));
    expect(next.blocks().length).toBe(d.blocks().length);
    next.blocks().forEach((a, i) => {
      const b = d.blocks()[i];
      if (b === undefined || a.blockId() === "expand0001") return;
      expect(j(a), "untouched blocks are kept exactly").toBe(j(b));
    });
  });

  /** Tricky blocks sit between an edited paragraph and a panel; each must remain unchanged. */
  test("tricky_blocks_survive_write_back", () => {
    const pua = puaBmp();
    const hb = { type: "hardBreak" };
    const cases: Json[] = [
      p("trick00001", [t("<!-- b:zzzzzz -->")]),
      p("trick00001", [t("<!-- align=center -->")]),
      p("trick00001", [t("a"), json.clone(hb), t("===")]),
      p("trick00001", [t("| a |"), json.clone(hb), t("| - |")]),
      p("trick00001", [t("<details>")]),
      p("trick00001", [t("[a]: https://x.io")]),
      {
        type: "blockquote",
        attrs: { blockId: "trick00001" },
        content: [p("trick00002", [t("[!NOTE]"), hb, t("x")])],
      },
      { type: "codeBlock", attrs: { blockId: "trick00001", language: "js" }, content: [t("```\n````\n~~~")] },
      {
        type: "expand",
        attrs: { blockId: "trick00001", title: 'a"b\\c]`$\n' },
        content: [p("trick00002", [t("x")])],
      },
      { type: "codeBlock", attrs: { blockId: "trick00001", title: "a --> b" }, content: [t("x")] },
      p("trick00001", [{ type: "mention", attrs: { email: "a@b.c", label: "]{x=y}" } }]),
      p("trick00001", [t(pua)]),
      p("trick00001", [t(`${pua}${MARKER}3${MARKER} :mention[x]{email=a@b.c}`)]),
    ];
    cases.forEach((tricky, i) => {
      const panel = {
        type: "panel",
        attrs: { blockId: "panel00001", kind: "tip" },
        content: [
          p("ppara00001", [t("in panel "), { type: "mention", attrs: { email: "ana@example.com", label: "Ana" } }]),
        ],
      };
      const [, , d] = load({
        type: "doc",
        content: [p("edit000001", [t("Ship on Friday")]), tricky, panel, p("tail000001", [t("end")])],
      });
      const next = fromMarkdownOnto(d, replacen(md(d), "Ship on Friday", "Ship on Monday"));
      let valid = true;
      try {
        validate(next.toJson());
      } catch {
        valid = false;
      }
      expect(valid, `case ${i}`).toBe(true);
      expect(j(next.blocks().slice(1)), `case ${i}: untouched blocks kept exactly`).toBe(j(d.blocks().slice(1)));
    });
  });

  test("finding7_a_pasted_block_cannot_take_a_pipe_cell_paragraph_id", () => {
    for (const [pasted, edit] of [
      ["impostor", false],
      ["Alpha", false],
      ["impostor", true],
      ["Alpha", true],
    ] as const) {
      const [y, f, d] = load(tablePage());
      const m = md(d);
      expect(m.includes("cellp00001"), "pipe-table cell ids are not in markdown").toBe(false);
      let edited = replacen(m, "<!-- b:table00001", `<!-- b:cellp00001 -->\n${pasted}\n\n<!-- b:table00001`);
      if (edit) edited = replacen(edited, "Beta", "Beth");
      const next = fromMarkdownOnto(d, edited);
      validate(next.toJson());
      expect(j(next.findBlock("cellp00001")), `${pasted}/${edit}: the cell keeps it`).toBe(
        j(d.findBlock("cellp00001")),
      );
      const holders = next.blocks().filter((b) => b.blockId() === "cellp00001").length;
      expect(holders, `${pasted}/${edit}: the pasted paragraph got a fresh id`).toBe(0);
      write(y, f, next);
      expect(j(readY(f).findBlock("cellp00001"))).toBe(j(d.findBlock("cellp00001")));
    }
  });

  test("finding8_a_duplicated_block_never_takes_the_original_id", () => {
    const page = {
      type: "doc",
      content: [p("aaaaaa0001", [t("keep me")]), p("bbbbbb0001", [t("other")]), p("cccccc0001", [t("last")])],
    };
    type Edit = (m: string, c: string) => string;
    const edits: [string, number, Edit][] = [
      ["copy at the end", 0, (m, c) => `${m}\n${c}\n`],
      ["copy at the start", 1, (m, c) => `${c}\n\n${m}`],
      ["copy at the end, original edited", 0, (m, c) => `${replacen(m, "keep me", "kept me")}\n${c}\n`],
    ];
    for (const [label, at, edit] of edits) {
      const [y, f, d] = load(json.clone(page));
      const before = elements(f);
      const m = md(d);
      const next = fromMarkdownOnto(d, edit(m, copy(m)));
      const ids: [string | undefined, string][] = next.blocks().map((b) => [b.blockId(), b.plainText()]);
      expect(ids.length, label).toBe(4);
      expect(ids[at]?.[0], `${label}: the original keeps its id: ${JSON.stringify(ids)}`).toBe("aaaaaa0001");
      expect(ids.filter(([id]) => id === "aaaaaa0001").length, label).toBe(1);
      write(y, f, next);
      const after = elements(f);
      for (const id of ["bbbbbb0001", "cccccc0001"]) {
        expect(el(after, id), `${label}: ${id} keeps its Yjs element`).toBe(el(before, id) as string);
      }
      if (!label.includes("edited")) {
        expect(el(after, "aaaaaa0001"), `${label}: the original keeps its element`).toBe(
          el(before, "aaaaaa0001") as string,
        );
      }
    }
  });

  test(
    "finding10_write_back_of_60k_blocks_is_linear",
    () => {
      const content: Json[] = [];
      for (let i = 0; i < 60_000; i++) content.push(para(i));
      const d = doc({ type: "doc", content });
      let start = Clock.start();
      const m = md(d);
      const read = start.elapsed();
      const edited = replacen(m, "Paragraph 30000 ", "Paragraph thirty thousand ");
      start = Clock.start();
      const next = fromMarkdownOnto(d, edited);
      const wall = start.wall();
      const took = start.assertWithin("60k-block from_markdown_onto", 5000);
      console.error(
        `60k blocks: to_markdown ${read.toFixed(3)}ms CPU, from_markdown_onto ${took.toFixed(3)}ms CPU (${wall.toFixed(3)}ms wall)`,
      );
      const changed: [Node, Node][] = [];
      next.blocks().forEach((a, i) => {
        const b = d.blocks()[i];
        if (b !== undefined && !a.eq(b)) changed.push([a, b]);
      });
      expect(changed.length).toBe(1);
      expect(changed[0]?.[0].blockId()).toBe("p000030000");
    },
    600_000,
  );

  test(
    "finding10_write_back_of_a_5k_row_directive_table_is_linear",
    () => {
      const rows: Json[] = [];
      for (let i = 0; i < 5_000; i++) {
        rows.push({ type: "tableRow", content: [cell(`r${i}`), cell(`b${i}`), cell(`c${i}`)] });
      }
      const first = json.get(rows[0] as json.JsonObject, "content") as json.JsonObject[];
      json.set(first[0] as json.JsonObject, "attrs", { background: "green" });
      const d = doc({ type: "doc", content: [{ type: "table", attrs: { blockId: "table00001" }, content: rows }] });
      const m = md(d);
      expect(m.includes("::tr"), "a coloured cell forces the directive form").toBe(true);
      const start = Clock.start();
      const next = fromMarkdownOnto(d, replacen(m, "r2500\n", "row 2500\n"));
      const wall = start.wall();
      const took = start.assertWithin("5k-row from_markdown_onto", 3000);
      console.error(
        `5k-row directive table: from_markdown_onto ${took.toFixed(3)}ms CPU (${wall.toFixed(3)}ms wall)`,
      );
      expect(j(row(next))).not.toBe(j(row(d)));
      expect(j(next.blocks()[0]?.content[2501])).toBe(j(d.blocks()[0]?.content[2501]));
    },
    600_000,
  );

  test(
    "finding15_refs_dedupe_is_linear",
    () => {
      const content: Json[] = [];
      for (let i = 0; i < 60_000; i++) content.push(link(i));
      const d = doc({ type: "doc", content });
      const start = Clock.start();
      const r = refs(d);
      start.assertWithin("refs dedupe", 1000);
      expect(r.links.length).toBe(40_000);
      expect(r.links[1]).toBe("https://example.com/some/long/path/1");
    },
    600_000,
  );
});
