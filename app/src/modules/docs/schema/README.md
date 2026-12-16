# Docs schema

`contract/docs/schema/schema.json` is the single source of truth for the document model: every node, mark, attr,
default, content expression and group.
The editor (`../editor`, Tiptap 3.31.4) builds its extensions to match it.
`crates/omz-docmodel` reads the same file with `include_str!`.
A change to the schema ships in one commit with the editor and the Rust side.

## Files

The contract files live in `contract/docs/schema/`.
The TypeScript that reads them lives here.

| File | What |
|---|---|
| `schema.json` (contract) | The schema. Its format is below. |
| `spec.ts` | A typed view of the JSON, `BLOCK_ID_TYPES`, `defaultAttrs`, `newBlockId`. |
| `pm.ts` | `pmSchema()`: a plain ProseMirror `Schema` built from the JSON, with attr validators (`attrError`, `urlAllowed`). `Node.fromJSON(pmSchema(), json).check()` validates a document. |
| `types.ts` | `DocJSON`, `NodeJSON`, `MarkJSON`, `NodeAttrsMap`, `MarkAttrsMap`, `NODE_NAMES`, `MARK_NAMES`. |
| `fixtures/every-node.json` (contract) | A valid document that uses every node and every mark. The Rust side loads it too. |
| `url-cases.json` (contract) | Every url-attr case: `{value, schemes, relative, maxLength, allowed, note}`. |
| `check.ts` | The attr checks without ProseMirror (`attrError`, re-exported by `pm.ts`) and the one render sanitizer. |
| `attr-specs.json` | The attrs of schema.json, compacted for the static bundle. `check.ts` reads it. |
| `attr-cases.json` (contract) | Sanitizer cases: `{node or mark, attr, value, clean, note}`. |
| `fixtures/table_spans.json` (contract) | The shared colspan and rowspan vector for the room, the server reader and the editor. |
| `schema.test.ts` | Checks names, defaults, the fixture, refusals and the round trip through Yjs. |

More on some of them:

- `every-node.json` moves together with `every-node.static.html`, `every-node.canonical.html`,
  `every-node.json.sha256` and `contract/docs/schema/CANONICAL.md`.
  One commit changes all of them, regenerated with `UPDATE_GOLDEN=1` (see CANONICAL.md).
  `golden.test.tsx` fails when the hash does not match the fixture.
- In `url-cases.json`, reader cases also carry `readerTrimmed`.
  That is the value after an HTML or Confluence reader trims surrounding ASCII whitespace and U+00A0.
  Markdown trims ASCII only, and stored values are never trimmed.
  `schema.test.ts` and the Rust sanitizer both run every case.
  A case the two sides disagree on is a bug.
- The sanitizer in `check.ts` is `nodeAttrs(type, attrs)` and `markAttrs(type, attrs)`.
  It keeps only the attrs of that type, each one valid or replaced by its default.
  An unknown or built-in type name has no attrs.
  DocStatic, the editor's toDOM and node views, and the editor schema itself read attrs through it.
  The editor schema matters here because a peer's raw Yjs can build any node.
- `attr-specs.json` is generated: `UPDATE_ATTR_SPECS=1 npx vitest run src/modules/docs/schema/check.test.ts`.
  `check.test.ts` fails when it drifts.
- `attr-cases.json` covers every attr that reaches a style, a class, a tag or a React child.
  It adds wrong types and the payloads from the security review.
  `check.test.ts` runs it, and the server render in omz-docmodel should run the same file.
  Each row repairs one attr.
  A mention with neither `id` nor `email` is valid: it names no one and shows as `@Label`.
  The Rust side tests that in `crates/omz-docmodel/tests/mentions.rs`,
  `a_mention_with_neither_id_nor_email_is_an_unresolved_mention`.
- `tableSpans.test.ts` runs every case of `table_spans.json` through Yjs, the sanitizer, the live node and the table
  count.
  A bigint is never stored, so for those cases only the refusal is compared.

## Changelog

Version 1 is still unreleased: no reader has shipped. Changes so far:

- `colwidth` items went from a minimum of 1 to 0.
  prosemirror-tables writes 0 for a spanned column without a width.
- `colwidth` gained `maxItems: 1000` and `lengthEquals: "colspan"`.

This stays version 1 only because nothing has been deployed.
From the first deploy on, loosening any constraint is a version question.
An old reader would reset what a new writer stores.

## Format

The top level has these keys:

- `name` and `version`. The version goes up on any change that does not only add.
- `topNode`, which is `doc`.
- `yjs`: the fragment name and binding.
- `blockId`: the policy below.
- `anchors`.
- `tokens`: value sets that enums refer to.
- `groups`, for documentation.
- `nodes`, an array. **Order matters.**
- `marks`, an array. Its order is the mark rank.

A node entry has these keys:

- `name`.
- `group`: space-separated, with ProseMirror semantics.
- `content`: a ProseMirror content expression. Absent means a leaf.
- `marks`. Absent means the ProseMirror default, all marks in inline content. `""` means none.
- `inline`, `atom` and `code`, each false when absent.
- `blockId`: true when the node carries the stable blockId attr.
- `dom`: the tag and `data-type` of the editor's HTML and clipboard serialization.
- `attrs`, an array.

A mark entry has `name`, `inclusive` (true when absent), `excludes` (the mark itself when absent), `dom` and `attrs`.

An attr entry has these keys:

- `name`, `type`, and `default`, which is always present.
- `nullable`, false when absent.
- `required`: the server refuses a write where the attr is null or missing.
  The editor still renders a chip that shows the broken state.
- `stripOnWrite`: input may carry the attr, but no write or derive keeps it.
  The server drops it, and every node the editor builds has its default.
  `mention.email` is one.
- Constraints, by type:

| type | JSON value | constraints |
|---|---|---|
| `string` | string | `maxLength`, `pattern`, and `lowercase`: a value that passes once lower-cased is stored lower-cased. `mention.id` is one: a person uuid with one stored form (API.md §8). |
| `integer` | integer | `min`, `max` |
| `number` | finite number | `min`, `max` |
| `boolean` | boolean | |
| `enum` | string | `values` |
| `uuid` | lowercase or uppercase 8-4-4-4-12 hex | |
| `url` | string | `schemes`, `relative`, `maxLength`. See the URL rules below. |
| `date` | `YYYY-MM-DD` | |
| `integerArray` | array of integers | `min` and `max` per item, `maxItems`, and `lengthEquals`: another attr of the node that gives the item count. For `colwidth` that is one width per column the cell spans, where 0 means the column has no width. |

URL rules:

- `schemes` lists lowercase schemes, each before a `:`.
- `relative` also allows `/path` and `#fragment`, never `//` or `/\`.
- No userinfo. The authority, as a browser parses it, must not contain `@`.
  The authority follows `scheme://`, or for http, https, ws, wss, ftp and file it follows any slashes.
  It runs up to the first `/`, `?` or `#`.
- These never appear anywhere: U+0000–U+0020, U+007F–U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F,
  U+205F, U+3000, U+FEFF and `\`.
  Nothing is trimmed.
- `maxLength`, on every string attr, counts UTF-16 code units.
  JS `.length` and `encode_utf16().count()` in omz-docmodel count the same.

Unknown attrs are dropped, since ProseMirror ignores them.
Missing attrs take the default.

## Nodes at a glance

- Blocks (`block` group): `paragraph`, `heading`, `bulletList`, `orderedList`, `taskList`, `decisionList`,
  `blockquote`, `codeBlock`, `horizontalRule`, `table`, `image`, `file`, `embed`, `linkCard`, `panel`, `expand`,
  `toc`, `childPages`, `include`, `mathBlock`, `diagram`.
- Layout (`layout` group, only directly in `doc`): `columns` → `column{2,3}`.
- Structure only: `listItem`, `taskItem`, `decisionItem`, `tableRow`, `tableHeader`, `tableCell`, `column`.
- Inline: `text`, `hardBreak`, `pageLink`, `entityLink`, `mention`, `date`, `status`, `emoji`, `math`.
- Marks: `link`, `bold`, `italic`, `underline`, `strike`, `code` (combines only with `link`), `textColor`,
  `highlight`, `subscript`, `superscript`.

Choices worth knowing:

- Inline math is `math`, an atom with a `latex` attr.
  Block math is `mathBlock` and mermaid is `diagram`.
  Both hold their source as `text*` content (`code: true`), so when two people edit the source at once, their changes
  merge character by character.
- The stable id of a `heading` is its `blockId`.
  Deep links are `#h-<blockId>` for headings and `#b-<blockId>` for any block.
- `pageLink` stores only `pageId` and an optional `targetBlockId`.
  Titles resolve per viewer and are never stored.
  `include` and `childPages` also store ids only.
- `image` and `file` store `attachmentId`, served through the page-checked `/attachments/{id}/content`, and `blobId`.
  `image.src` is only for external images, which render through the unfurl image proxy.
  `naturalWidth` and `naturalHeight` reserve the aspect ratio, so static paint and the live editor never shift.
- Whether an `expand` is open is per viewer and never stored.
  Link previews (`linkCard`, smart links) are fetched per viewer and never stored.
- `textColor`, `highlight` and cell `background` hold a colour token from `tokens.color`.
  The editor maps tokens to CSS variables with a light and a dark value.
- Panels and status render neutrally: a glyph and a coloured word, with no tinted box and no coloured border.
  `panel.kind` and `status.tone` pick the glyph and the colour of the word.
- `decisionList` and `decisionItem` (the Confluence "Decision") sit in v1 next to task lists.

## blockId policy

Every node with `"blockId": true` carries `blockId`, matching `^[A-Za-z0-9_-]{6,64}$`, at any depth: top-level
blocks, list items, and blocks nested in quotes, panels, expands, columns and table cells.
New ids are 10 characters of `[0-9a-z]` from a CSPRNG (`newBlockId`).

For local edits, the editor plugin fills missing ids and gives duplicates new ones.
The later duplicate in document order gets the new id.
Splitting a block therefore keeps the id on the first half.
The server does the same in `validate` and `write_y` for REST, MCP and import writes.
Clients never re-id a remote transaction, one that came from Yjs, so two clients never fight over one block.

## Yjs mapping

The mapping is y-prosemirror's, as `@tiptap/y-tiptap` 3.3.0 implements it.

There is one `Y.Doc` per page.
The document is `ydoc.getXmlFragment("default")`, the default `field` of Tiptap Collaboration.
The helpers of y-tiptap, such as `prosemirrorJSONToYDoc`, default to `"prosemirror"` instead.
Always pass `"default"`.

- The fragment is the `doc` node itself, and its children are the top-level blocks.
  There is no `doc` element.
- Every non-text node is a `Y.XmlElement` whose `nodeName` is the node type name (`paragraph`, `panel`, `mention`).
- Node attrs are element attributes holding JSON values: strings, numbers, booleans, and arrays such as `colwidth`.
  **An attr whose value is `null` is not stored** (`removeAttribute`).
  Readers fill missing attrs from the defaults.
  Non-null attrs are stored even when they equal the default.
- Each maximal run of adjacent text nodes in a parent is one `Y.XmlText`.
  Marks are formatting attributes on the text delta.
  The key is the mark name, and the value is the mark's attrs object (`{}` for marks without attrs).
  Every mark in this schema excludes itself.
  So the `<mark>--<hash>` keys that y-prosemirror uses for overlapping marks never occur.
- Inline non-text nodes (`hardBreak`, `mention`, `pageLink` and the rest) are `Y.XmlElement`s.
  They sit between the `Y.XmlText` runs, in document order.
- Code-content nodes (`codeBlock`, `mathBlock`, `diagram`) hold one `Y.XmlText` without formatting.
- An empty textblock is an element with no children.

An example from `schema.test.ts`: `<paragraph blockId="abcdefghij" indent=0>` holds
`XmlText [{insert:"Hi "}, {insert:"there", attributes:{bold:{}, link:{href:"https://x.example/"}}}]`, then
`<mention email="a@example.com" label="A">`.
The mention's `id` is null, so it is absent.

Rules for anyone writing the Y doc outside the editor (server writers, import, restore):

- Write only node names, mark names and required attrs that the schema of the deployed editor knows.
  y-prosemirror **deletes** an element it cannot build, such as one with an unknown node name.
  The editor runs with Tiptap's content check on.
  A client that meets unknown content therefore stops syncing instead of deleting it.
  Never deploy a server schema ahead of the client schema.
- y-prosemirror still builds content that breaks a content expression, because it uses `schema.node`, which does not
  check content.
  So the server validates with `validate` before `write_y`.
- Never write a `ychange` attribute. y-prosemirror keeps it for snapshot diffs.

## Exports

```ts
import {
  schemaJson, SCHEMA_VERSION, FRAGMENT, BLOCK_ID_ATTR, BLOCK_ID_RE, BLOCK_ID_TYPES,
  nodeSpec, markSpec, defaultAttrs, newBlockId, pmSchema, buildPmSchema, attrError, urlAllowed,
  nodeAttrs, markAttrs, NODE_NAMES, MARK_NAMES,
} from "app/src/modules/docs/schema";
import type { DocJSON, NodeJSON, MarkJSON, NodeName, MarkName, NodeAttrsMap, MarkAttrsMap } from "app/src/modules/docs/schema";
```
