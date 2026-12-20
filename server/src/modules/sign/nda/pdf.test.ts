// The PDF opens in pdf.js, holds the filled values and the attribution, and each signer's field box sits on its row
// of the signature block.

import { availableParallelism } from "node:os";

import { describe, expect, test } from "bun:test";

import { fill, readHtml } from "./body.ts";
import { MARGIN, type Placed, PAGE, SIGNATURE_ROWS, render } from "./pdf.ts";
import { MODIFIED_NOTE, attributionRuns, attributionText, starterOf } from "./starters.ts";

// pdf.js replaces `globalThis.navigator` on import when it has no `language` (Bun's has none). Bun's
// `os.availableParallelism()` reads `navigator.hardwareConcurrency`, so every later test in the same `bun test`
// process would see it return undefined and core's worker pool would fail to start. Import pdf.js here, after saving
// the real navigator, and put it back straight away; pdf.js only needs `platform` and `userAgent`, which Bun's has.
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
else Reflect.deleteProperty(globalThis, "navigator");

const VALUES = {
  counterparty_name: "Jordan Example",
  counterparty_company: "Example Corp",
  counterparty_email: "jordan@example.com",
  effective_date: "December 20, 2026",
  our_signer: "Ada Example",
  our_company: "Example Labs",
};

interface Text {
  str: string;
  x: number;
  /** From the top of the page, in points, to the text's baseline. */
  top: number;
}

async function open(pdf: Uint8Array) {
  const task = getDocument({ data: pdf.slice(), useSystemFonts: false });
  const doc = await task.promise;
  const pages: { texts: Text[]; links: string[]; text: string }[] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const texts: Text[] = [];
    for (const item of content.items) {
      if (!("str" in item)) continue;
      texts.push({ str: item.str, x: item.transform[4] as number, top: PAGE.height - (item.transform[5] as number) });
    }
    const links = (await page.getAnnotations())
      .map((a: { url?: string }) => a.url)
      .filter((u: string | undefined): u is string => typeof u === "string");
    pages.push({ texts, links, text: texts.map((t) => t.str).join(" ").replace(/\s+/gu, " ") });
  }
  await task.destroy();
  return pages;
}

async function renderStarter(kind: "nda" | "mnda", html?: string) {
  const starter = starterOf(kind);
  const body = html ?? starter.html;
  const parties =
    kind === "mnda"
      ? [
          { heading: "PARTY 1", company: VALUES.our_company },
          { heading: "PARTY 2", company: VALUES.counterparty_company },
        ]
      : [{ heading: "RECIPIENT", company: VALUES.counterparty_company }];
  return render({
    title: starter.manifest.title,
    kind,
    blocks: fill(readHtml(body), VALUES),
    parties,
    footer: attributionRuns(starter.manifest, body !== starter.html),
  });
}

function landsOnRow(field: Placed, texts: readonly Text[], label: string): void {
  const top = (field.y / 100) * PAGE.height;
  const left = (field.x / 100) * PAGE.width;
  const row = texts.find((t) => t.str === label);
  expect(row, `no ${label} label`).toBeDefined();
  if (row === undefined) return;
  // The box starts on the label's row (its top within a line of the label's baseline) and right of the labels.
  expect(Math.abs(top - (row.top - 9)) < 8, `${field.field} at ${top}, label ${label} at ${row.top}`).toBe(true);
  expect(left > row.x + 100).toBe(true);
  // Inside the page's margins, as the text is.
  expect(left + (field.width / 100) * PAGE.width, `${field.field} runs into the right margin`).toBeLessThanOrEqual(PAGE.width - MARGIN.right);
  expect(field.y + field.height <= 100).toBe(true);
}

describe("nda pdf", () => {
  test("the mutual NDA renders three Letter pages with the values, attribution and links", async () => {
    const out = await renderStarter("mnda");
    expect(new TextDecoder().decode(out.pdf.slice(0, 5))).toBe("%PDF-");
    const pages = await open(out.pdf);
    expect(pages.length).toBe(out.pages);
    expect(out.pages).toBe(3);
    const all = pages.map((p) => p.text).join(" ");
    expect(all).toContain("December 20, 2026");
    expect(all).toContain("Example Labs");
    expect(all).toContain("Example Corp");
    expect(all).toContain("Mutual Non-Disclosure Agreement");
    expect(all).toContain("PARTY 1");
    expect(all).not.toContain("data-field");
    const line = attributionText(starterOf("mnda").manifest, false);
    for (const [index, page] of pages.entries()) {
      expect(page.text).toContain(line);
      expect(page.text).not.toContain(MODIFIED_NOTE);
      expect(page.text).toContain(`${index + 1} / 3`);
      expect(page.links).toContain("https://creativecommons.org/licenses/by/4.0/");
    }
    expect(pages[0]?.links).toContain("https://commonpaper.com/standards/mutual-nda/1.0");
    // The terms start on a new page, as in the publisher's file.
    expect(pages[1]?.text.startsWith("Introduction")).toBe(true);
    expect(pages[0]?.text).not.toContain("Introduction");
  });

  test("each signer's fields land on the rows of the signature block", async () => {
    for (const kind of ["mnda", "nda"] as const) {
      const out = await renderStarter(kind);
      const pages = await open(out.pdf);
      const parties = kind === "mnda" ? 2 : 1;
      expect(out.fields.length).toBe(parties * 5);
      for (let party = 0; party < parties; party += 1) {
        const mine = out.fields.filter((f) => f.party === party);
        expect(mine.map((f) => f.field)).toEqual(["signature", "name", "title", "email", "date"]);
        for (const field of mine) {
          expect(field.page).toBe(1);
          const label = SIGNATURE_ROWS.find((r) => r.field === field.field)?.label ?? "";
          landsOnRow(field, pages[0]?.texts ?? [], label);
        }
        // Rows run down the page in order.
        const tops = mine.map((f) => f.y);
        expect(tops).toEqual(tops.toSorted((a, b) => a - b));
      }
      if (kind === "mnda") {
        const [one, two] = [out.fields[0], out.fields[5]];
        expect(one && two && two.x > one.x + one.width).toBe(true);
        expect(one?.y).toBe(two?.y);
      }
    }
  });

  test("the one-way NDA has the recipient's column only and its own attribution", async () => {
    const out = await renderStarter("nda");
    const pages = await open(out.pdf);
    const all = pages.map((p) => p.text).join(" ");
    expect(all).toContain("RECIPIENT");
    expect(all).not.toContain("PARTY 1");
    expect(all).toContain("One-Way NDA");
    // Discloser is our company, filled into the cover page.
    const cover = pages[0]?.texts ?? [];
    const discloser = cover.find((t) => t.str === "Discloser");
    const company = cover.find((t) => t.str === "Example Labs");
    expect(discloser && company && Math.abs(discloser.top - company.top) < 2).toBe(true);
    for (const page of pages) {
      expect(page.text).toContain("Common Paper One-Way Non-Disclosure Agreement free to use under CC BY 4.0.");
    }
  });

  test("changed wording says so in the footer of every page", async () => {
    const starter = starterOf("mnda");
    const changed = starter.html.replace("Mutual Non-Disclosure Agreement</h1>", "Mutual NDA</h1>");
    expect(changed).not.toBe(starter.html);
    const out = await renderStarter("mnda", changed);
    const pages = await open(out.pdf);
    for (const page of pages) expect(page.text).toContain(MODIFIED_NOTE);
  });

  test("wording of your own has no attribution, and loads nothing from outside", async () => {
    const out = await render({
      title: "Own",
      kind: "nda",
      blocks: readHtml('<h1>Our NDA</h1><p>Plain words.</p><p><a href="https://example.com/terms">terms</a></p>'),
      parties: [{ heading: "RECIPIENT", company: "Example Corp" }],
      footer: null,
    });
    const pages = await open(out.pdf);
    expect(pages.length).toBe(1);
    expect(pages[0]?.text).not.toContain("CC BY");
    expect(pages[0]?.links).toEqual(["https://example.com/terms"]);
    expect(out.fields.length).toBe(0);
  });

  test("pdf.js leaves the process's navigator and parallelism as they were", () => {
    expect(Object.getOwnPropertyDescriptor(globalThis, "navigator")).toEqual(realNavigator);
    const threads = availableParallelism();
    expect(Number.isSafeInteger(threads) && threads > 0).toBe(true);
  });
});
