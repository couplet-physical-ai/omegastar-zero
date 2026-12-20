// Makes each starter's body HTML from the publisher's editable file, with mammoth (DOCX to HTML).
// It runs when a starter changes, never in the server: `bun src/modules/sign/nda/convert.ts --write` writes
// `starters/<body>.html`, and `starters.test.ts` checks the files still equal what the installed mammoth makes.
//
// What this changes, and nothing else (the words stay mammoth's words):
// - the first paragraph, the title, becomes a heading;
// - each cover-page blank listed in the manifest's `fields` becomes that fill-in field;
// - the publisher's signature table (headed by the manifest's `signatures`) becomes the signature block,
//   which draws the same table with the signing fields placed (`pdf.ts`). A page break follows it, where
//   the publisher's file starts the terms on a new page.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import mammoth from "mammoth";

import { type Block, type Inline, isFieldKey, inlinesOf, readHtml, writeHtml } from "./body.ts";
import { type Manifest, starters } from "./starters.ts";

const DIR = join(import.meta.dir, "starters");

/** The editable file of a starter: the one the body comes from. */
export function editableFile(manifest: Manifest): string {
  const file = manifest.files.find((f) => f.role === "editable") ?? manifest.files.find((f) => f.name.endsWith(".docx"));
  if (file === undefined) throw new Error(`${manifest.id} has no DOCX`);
  return join(DIR, file.name);
}

/** mammoth's HTML of the starter's editable file, as it comes. */
export async function mammothHtml(manifest: Manifest): Promise<string> {
  const result = await mammoth.convertToHtml({ buffer: readFileSync(editableFile(manifest)) });
  return result.value;
}

function textOf(blocks: readonly Block[]): string {
  let out = "";
  for (const item of inlinesOf(blocks)) if (item.kind === "text") out += item.text;
  return out;
}

function mapInlines(content: readonly Inline[], manifest: Manifest, found: Set<string>): Inline[] {
  const out: Inline[] = [];
  for (const item of content) {
    if (item.kind !== "text") {
      out.push(item);
      continue;
    }
    let rest = item.text;
    for (;;) {
      let hit: { at: number; text: string; field: string } | null = null;
      for (const blank of manifest.fields) {
        const at = rest.indexOf(blank.text);
        if (at >= 0 && (hit === null || at < hit.at)) hit = { at, ...blank };
      }
      if (hit === null || !isFieldKey(hit.field)) break;
      found.add(hit.text);
      if (hit.at > 0) out.push({ kind: "text", text: rest.slice(0, hit.at), marks: item.marks });
      out.push({ kind: "field", key: hit.field, marks: item.marks });
      rest = rest.slice(hit.at + hit.text.length);
    }
    if (rest !== "") out.push({ kind: "text", text: rest, marks: item.marks });
  }
  return out;
}

function mapBlocks(blocks: readonly Block[], manifest: Manifest, found: Set<string>): Block[] {
  return blocks.map((block): Block => {
    switch (block.kind) {
      case "p":
      case "h1":
      case "h2":
      case "h3":
        return { kind: block.kind, content: mapInlines(block.content, manifest, found) };
      case "ul":
      case "ol":
        return { kind: block.kind, items: block.items.map((item) => mapBlocks(item, manifest, found)) };
      case "table":
        return {
          kind: "table",
          rows: block.rows.map((row) => row.map((cell) => ({ ...cell, content: mapBlocks(cell.content, manifest, found) }))),
        };
      case "signatures":
      case "pagebreak":
        return block;
    }
  });
}

/** Whether `block` is the publisher's signature table: its first row names the parties. */
export function isSignatureTable(block: Block, manifest: Manifest): boolean {
  if (block.kind !== "table") return false;
  const head = block.rows[0] ?? [];
  const words = head.map((cell) => textOf(cell.content).trim()).filter((text) => text !== "");
  return words.length === manifest.signatures.length && words.every((text, i) => text === manifest.signatures[i]);
}

/** The starter's body from mammoth's HTML. */
export function starterBody(raw: string, manifest: Manifest): string {
  const found = new Set<string>();
  const blocks = mapBlocks(readHtml(raw), manifest, found);
  const missing = manifest.fields.filter((blank) => !found.has(blank.text));
  if (missing.length > 0) throw new Error(`${manifest.id}: no blank ${missing.map((m) => m.text).join(", ")}`);
  const first = blocks[0];
  if (first?.kind === "p") blocks[0] = { kind: "h1", content: first.content };
  const at = blocks.findIndex((block) => isSignatureTable(block, manifest));
  if (at < 0) throw new Error(`${manifest.id}: no signature table`);
  blocks.splice(at, 1, { kind: "signatures" }, { kind: "pagebreak" });
  return writeHtml(blocks);
}

/** Converts every starter; with `write`, saves each body file. */
export async function convertAll(write: boolean): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const starter of starters()) {
    const html = starterBody(await mammothHtml(starter.manifest), starter.manifest);
    out.set(starter.manifest.body, html);
    if (write) writeFileSync(join(DIR, starter.manifest.body), `${html}\n`);
  }
  return out;
}

if (import.meta.main) {
  const made = await convertAll(process.argv.includes("--write"));
  for (const [name, html] of made) process.stdout.write(`${name}: ${html.length} characters\n`);
}
