// Documents include hostile strings in every place `toMarkdown` writes text.
// Coverage includes plain and marked runs, code spans, inline and block math, labels and attributes.
// Cases also cover directive attributes, headings, list items, cells and alt text.
import type { Json } from "../../json.ts";
import { trim } from "../../rs.ts";

export const UUID = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";

/** Link targets the URL rule accepts, with characters markdown must escape in a destination. */
export const HREFS: readonly string[] = [
  "https://x.io/a(b)",
  "https://x.io/?a=1&b=2",
  "https://x.io/&lt;x&gt;",
  "https://x.io/<script>",
  "https://x.io/`x`",
  'https://x.io/"q"',
  "https://x.io/[a]",
  "https://www.evil.example/",
  "mailto:a@x.io",
  "/rel/path",
  "#frag",
  "omegastar://page/1",
];

/** Strings handed out in order, cycling (an empty set gives `x`). */
export class Strs {
  all: string[];
  at: number;

  constructor(all: string[]) {
    this.all = all;
    this.at = 0;
  }

  any(): string {
    const s = this.all[this.at % Math.max(this.all.length, 1)] ?? "x";
    this.at += 1;
    return s;
  }

  /** One line, at most `max` UTF-16 units. */
  fit(max: number): string {
    let out = "";
    for (const c of this.any()) {
      if (c === "\n" || c === "\r") continue;
      if (out.length + c.length > max) break;
      out += c;
    }
    return out;
  }

  /** One non-empty line. */
  line(): string {
    const s = this.fit(120);
    return s === "" ? "x" : s;
  }

  /** Text for `**`/`_`/`~~` spans: markdown moves their edge whitespace out, so there is none. */
  trimmed(): string {
    const s = trim(this.line());
    return s === "" ? "x" : s;
  }

  href(): string {
    const k = this.at;
    this.at += 1;
    return HREFS[k % HREFS.length] ?? "#x";
  }
}

function t(text: string, marks: Json): Json {
  return { type: "text", text, marks };
}

/**
 * Select seven consecutive inline positions from the full set: runs for each mark kind, code spans, math and atoms.
 * Start at a rotating offset so every position appears across cases.
 * Each document stays small.
 */
export function inline(s: Strs): Json {
  const from = s.at % 11;
  const all = everyInline(s);
  return all.slice(from, from + 7);
}

function everyInline(s: Strs): Json[] {
  const out: Json[] = [];
  out.push(t(s.line(), []));
  {
    const label = s.line();
    const email = s.line();
    out.push({ type: "mention", attrs: { label, email, id: UUID } });
  }
  out.push(t(s.trimmed(), [{ type: "bold" }]));
  out.push({ type: "math", attrs: { latex: s.fit(400) } });
  out.push(t(s.line(), [{ type: "code" }]));
  {
    const id = s.line();
    const label = s.line();
    out.push({ type: "entityLink", attrs: { kind: "part", id, label } });
  }
  {
    const text = s.line();
    out.push(t(text, [{ type: "link", attrs: { href: s.href() } }]));
  }
  out.push({ type: "status", attrs: { text: s.fit(64), tone: "info" } });
  out.push(t(s.line(), [{ type: "underline" }]));
  {
    const char = `${Array.from(s.fit(32)).slice(0, 8).join("")}e`;
    const name = s.fit(64);
    out.push({ type: "emoji", attrs: { char, name } });
  }
  out.push(t(s.trimmed(), [{ type: "italic" }]));
  out.push({ type: "date", attrs: { date: "2026-11-13" } });
  out.push(t(s.line(), [{ type: "textColor", attrs: { color: "red" } }]));
  out.push({ type: "pageLink", attrs: { pageId: UUID } });
  out.push(t(s.line(), [{ type: "highlight", attrs: { color: "blue" } }, { type: "superscript" }]));
  out.push(t(s.trimmed(), [{ type: "strike" }]));
  out.push(t(s.line(), []));
  return out;
}

function para(content: Json, align: boolean): Json {
  const attrs: Json = align ? { textAlign: "center" } : {};
  return { type: "paragraph", attrs, content };
}

/** A paragraph that starts like a link reference definition (a link whose code text has `]:`), then `s`. */
function refdef(s: Strs): Json {
  const link: Json = [{ type: "link", attrs: { href: "https://x.io" } }, { type: "code" }];
  return para([t("]:", link), t(s.line(), [])], false);
}

function item(kind: string, first: Json, more: Json[]): Json {
  const attrs: Json = kind === "taskItem" ? { checked: true } : {};
  return { type: kind, attrs, content: [first, ...more] };
}

function lists(s: Strs): Json[] {
  const out: Json[] = [];
  {
    const first = para(inline(s), false);
    const second = para([t(s.line(), [])], false);
    const i1 = item("listItem", first, [second]);
    const i2 = item("listItem", para(inline(s), true), []);
    const i3 = item("listItem", refdef(s), []);
    out.push({ type: "bulletList", content: [i1, i2, i3] });
  }
  out.push({ type: "orderedList", attrs: { start: 3 }, content: [item("listItem", para(inline(s), false), [])] });
  out.push({ type: "taskList", content: [item("taskItem", para(inline(s), true), [])] });
  out.push({ type: "decisionList", content: [{ type: "decisionItem", content: inline(s) }] });
  return out;
}

function containers(s: Strs): Json[] {
  const out: Json[] = [];
  {
    const a = para(inline(s), false);
    const b = refdef(s);
    out.push({ type: "blockquote", content: [a, b] });
  }
  {
    const emoji = s.fit(32);
    out.push({ type: "panel", attrs: { kind: "warning", emoji }, content: [para(inline(s), false)] });
  }
  {
    const title = s.fit(500);
    out.push({ type: "expand", attrs: { title }, content: [para(inline(s), true)] });
  }
  return out;
}

function cell(kind: string, content: Json, width: number | undefined): Json {
  return {
    type: kind,
    attrs: { colwidth: width === undefined ? null : [width] },
    content: [para(content, false)],
  };
}

const row = (cells: Json[]): Json => ({ type: "tableRow", content: cells });

function tables(s: Strs): Json[] {
  const h1 = cell("tableHeader", inline(s), undefined);
  const h2 = cell("tableHeader", [t(s.line(), [])], undefined);
  const c1 = cell("tableCell", [t(s.line(), [])], undefined);
  const c2 = cell("tableCell", inline(s), undefined);
  const pipe = [row([h1, h2]), row([c1, c2])];
  const w1 = cell("tableHeader", inline(s), 120);
  const w2 = cell("tableCell", inline(s), undefined);
  const wide = [row([w1, w2])];
  return [
    { type: "table", content: pipe },
    { type: "table", content: wide },
  ];
}

function leaves(s: Strs): Json[] {
  const src = HREFS.find((h) => h.startsWith("https")) ?? "https://x.io/";
  const out: Json[] = [];
  {
    const title = s.fit(200);
    const a = s.any();
    const b = s.any();
    out.push({ type: "codeBlock", attrs: { language: "rust", title }, content: [t(`${a}\n${b}`, [])] });
  }
  out.push({ type: "mathBlock", content: [t(s.line(), [])] });
  {
    const alt = s.fit(1000);
    const caption = s.line();
    out.push({ type: "image", attrs: { src, alt, caption } });
  }
  {
    const alt = s.line();
    const caption = s.line();
    out.push({ type: "image", attrs: { src: "https://x.io/a.png", alt, caption, width: 640 } });
  }
  {
    const name = s.fit(512);
    const mime = s.fit(255);
    out.push({ type: "file", attrs: { blobId: UUID, name, mime } });
  }
  out.push({ type: "linkCard", attrs: { url: "https://example.com/" } });
  return out;
}

/** A document holding `strings` in every position. */
export function doc(strings: string[]): Json {
  const s = new Strs(strings);
  const blocks: Json[] = [para(inline(s), false), para(inline(s), true), refdef(s)];
  blocks.push({ type: "heading", attrs: { level: 2 }, content: inline(s) });
  blocks.push(...lists(s));
  blocks.push(...containers(s));
  blocks.push(...tables(s));
  blocks.push(...leaves(s));
  return { type: "doc", content: blocks };
}
