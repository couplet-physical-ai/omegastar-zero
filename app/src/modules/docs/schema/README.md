# Docs schema

`schema.json` is the single source of truth for the document model: every node, mark, attr, default, content
expression and group. The editor (`../editor`, Tiptap 3.31.4) builds its extensions to match it, and
`crates/omegastar-docmodel` mirrors it with `include_str!` plus a test that fails on drift. Owner: `docs-editor`.
Change it only through that thread; any change ships with the editor and the Rust mirror together.

## Files

| File | What |
|---|---|
| `schema.json` | The schema (format below). |
| `spec.ts` | Typed view of the JSON, `BLOCK_ID_TYPES`, `defaultAttrs`, `newBlockId`. |
| `pm.ts` | `pmSchema()`: a plain ProseMirror `Schema` built from the JSON, with attr validators (`attrError`, `urlAllowed`). `Node.fromJSON(pmSchema(), json).check()` validates a document. |
| `types.ts` | `DocJSON`, `NodeJSON`, `MarkJSON`, `NodeAttrsMap`, `MarkAttrsMap`, `NODE_NAMES`, `MARK_NAMES`. |
| `fixtures/every-node.json` | A valid document that uses every node and every mark. The Rust mirror should load it too. It moves together with `every-node.static.html`, `every-node.canonical.html`, `every-node.json.sha256` and `editor/static/CANONICAL.md`: one commit changes all of them, regenerated with `UPDATE_GOLDEN=1` (see CANONICAL.md); `golden.test.tsx` fails when the hash does not match the fixture. |
| `url-cases.json` | Every url-attr case `{value, schemes, relative, maxLength, allowed, note}`, plus `readerTrimmed` on reader cases: the result after an HTML/Confluence reader trims surrounding ASCII whitespace and U+00A0 (Markdown trims ASCII only; stored values are never trimmed). `schema.test.ts` and the Rust sanitizer both run it; a case either side disagrees on is a bug. |
| `check.ts` | The attr checks without ProseMirror (`attrError`; `pm.ts` re-exports it) and the one render sanitizer, `nodeAttrs(type, attrs)` / `markAttrs(type, attrs)`: only that type's attrs, each valid or its default (an unknown or built-in type name has none). DocStatic, the editor's toDOM and node views, and the editor schema itself (every node a peer's raw Yjs builds) read attrs through it. |
| `attr-specs.json` | schema.json's attrs, compacted for the static bundle (check.ts reads it). Generated: `UPDATE_ATTR_SPECS=1 npx vitest run src/modules/docs/schema/check.test.ts`; `check.test.ts` fails when it drifts. |
| `attr-cases.json` | Sanitizer cases `{node or mark, attr, value, clean, note}`: every attr that reaches a style, a class, a tag or a React child, wrong types and the security review's payloads. `check.test.ts` runs it; docmodel's server render should run the same file. One attr's repair per row: a mention with neither `id` nor `email` (refused on write, read as text) is docs-model's `crates/omegastar-docmodel/tests/mentions.rs` `a_mention_with_neither_id_nor_email_is_refused_and_reads_as_text`. |
| `fixtures/table_spans.json` | The shared colspan/rowspan vector (room, server reader, editor), byte-identical to omega-star-core's `crates/omegastar-docmodel/tests/fixtures/table_spans.json` (core gets this one through its contracts copy of `fixtures/`); `tableSpans.test.ts` runs every case through Yjs, the sanitizer, the live node and the table count (a bigint is never stored: only its refusal is compared). |
| `schema.test.ts` | Names match the types, every default passes its own check, the fixture is valid and covers everything, bad attrs and structure are refused, and the fixture round-trips through Yjs. |

## Changelog

- Version 1, still unreleased (no reader has shipped): colwidth items min 1 → 0 (prosemirror-tables writes 0 for a
  spanned column without a width; f70c0748), `maxItems: 1000` and `lengthEquals: "colspan"` (2d9ca990). This stays
  version 1 only because nothing has deployed; from the first deploy on, loosening any constraint is a version
  question (an old reader would reset what a new writer stores).

## Format

Top level: `name`, `version` (bumped on any change that is not purely additive), `topNode` (`doc`), `yjs`
(fragment name and binding), `blockId` (policy), `anchors`, `tokens` (value sets referenced by enums), `groups`
(documentation), `nodes` (array, **order matters**), `marks` (array, order = mark rank).

Node entry: `name`; `group` (space-separated, ProseMirror semantics); `content` (ProseMirror content expression;
absent = leaf); `marks` (absent = ProseMirror default: all marks in inline content; `""` = none); `inline`, `atom`,
`code` (absent = false); `blockId` (true = carries the stable blockId attr); `dom` (tag and `data-type` of the
editor's HTML/clipboard serialization); `attrs` (array).

Mark entry: `name`; `inclusive` (absent = true); `excludes` (absent = the mark itself); `dom`; `attrs`.

Attr entry: `name`, `type`, `default` (always present), `nullable` (absent = false), `required` (the server refuses a
write where it is null or missing; the editor still renders a broken-state chip), `stripOnWrite` (input may carry
it, no write or derive keeps it: the server drops it and every node the editor builds has its default;
`mention.email`), and constraints:

| type | JSON value | constraints |
|---|---|---|
| `string` | string | `maxLength`, `pattern`; `lowercase`: a value that passes once lower-cased is stored lower-cased (`mention.id`: a person uuid, one stored form, API.md §8) |
| `integer` | integer | `min`, `max` |
| `number` | finite number | `min`, `max` |
| `boolean` | boolean | |
| `enum` | string | `values` |
| `uuid` | lowercase or uppercase 8-4-4-4-12 hex | |
| `url` | string | `schemes` (lowercase scheme before `:`), `relative` (also `/path`, never `//` or `/\`, and `#fragment`), `maxLength`; no userinfo: the authority, as a browser parses it (after `scheme://`, or for http/https/ws/wss/ftp/file after any slashes, up to the first `/`, `?` or `#`), must not contain `@`; never U+0000–U+0020, U+007F–U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF or `\` anywhere; nothing trimmed. `maxLength` (every string attr) counts UTF-16 code units, as JS `.length` and docmodel's `encode_utf16().count()` do |
| `date` | `YYYY-MM-DD` | |
| `integerArray` | array of integers | `min`, `max` per item; `maxItems`; `lengthEquals`: another attr of the node, the array holds exactly that many items (`colwidth`: one width per column the cell spans, 0 = that column has no width) |

Unknown attrs are dropped (ProseMirror ignores them); missing attrs take the default.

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

- Inline math is `math` (atom, `latex` attr). Block math is `mathBlock` and mermaid is `diagram`: both hold their
  source as `text*` content (`code: true`), so two people editing the source merge character by character.
- `heading`'s stable id is its `blockId`; deep links are `#h-<blockId>` (headings) and `#b-<blockId>` (any block).
- `pageLink` stores only `pageId` (+ optional `targetBlockId`). Titles resolve per viewer and are never stored.
  `include` and `childPages` likewise store ids only.
- `image`/`file` store `attachmentId` (served through the page-checked `/attachments/{id}/content`) and `blobId`;
  `image.src` is only for external images, which render through the unfurl image proxy.
  `naturalWidth`/`naturalHeight` reserve the aspect ratio so static paint and the live editor never shift.
- `expand` open/closed state is per viewer and never stored. Link previews (`linkCard`, smart links) are fetched per
  viewer and never stored.
- `textColor`, `highlight` and cell `background` hold a colour token from `tokens.color`; the editor maps tokens to
  theme-aware CSS variables (dark and light). Panels and status are rendered neutrally (glyph + coloured word, no
  tinted box or coloured border); `panel.kind` and `status.tone` pick the glyph and word colour.
- `decisionList` / `decisionItem` (Confluence "Decision") are in v1 next to task lists.

## blockId policy

Every node with `"blockId": true` carries `blockId` (pattern `^[A-Za-z0-9_-]{6,64}$`), at any depth: top-level
blocks, list items, and blocks nested in quotes, panels, expands, columns and table cells. New ids are 10 characters
of `[0-9a-z]` from a CSPRNG (`newBlockId`). The editor plugin fills missing ids and re-ids duplicates for local
edits (the later duplicate in document order gets the new id, so splitting a block keeps the id on the first half).
The server does the same in `validate` / `write_y` for REST, MCP and import writes. Remote (Yjs-origin) transactions
are never re-id'd by clients, so two clients never fight over one block.

## Yjs mapping (y-prosemirror, as implemented by `@tiptap/y-tiptap` 3.3.0)

One `Y.Doc` per page. The document is `ydoc.getXmlFragment("default")` (Tiptap Collaboration's default `field`; note
that y-tiptap's own helpers such as `prosemirrorJSONToYDoc` default to `"prosemirror"`, so always pass `"default"`).

- The fragment is the `doc` node itself: its children are the top-level blocks. There is no `doc` element.
- Every non-text node is a `Y.XmlElement` whose `nodeName` is the node type name (`paragraph`, `panel`, `mention`, ...).
- Node attrs are element attributes holding JSON values (strings, numbers, booleans, arrays such as `colwidth`).
  **An attr whose value is `null` is not stored** (`removeAttribute`); readers fill missing attrs from the defaults.
  Non-null attrs are stored even when they equal the default.
- Each maximal run of adjacent text nodes in a parent is one `Y.XmlText`. Marks are formatting attributes on the
  text delta: key = mark name, value = the mark's attrs object (`{}` for marks without attrs). Every mark in this
  schema excludes itself, so the `<mark>--<hash>` keys y-prosemirror uses for overlapping marks never occur.
- Inline non-text nodes (`hardBreak`, `mention`, `pageLink`, ...) are `Y.XmlElement`s between the `Y.XmlText` runs,
  in document order. Code-content nodes (`codeBlock`, `mathBlock`, `diagram`) hold one `Y.XmlText` without
  formatting. An empty textblock is an element with no children.
- Example (from `schema.test.ts`): `<paragraph blockId="abcdefghij" indent=0>` containing
  `XmlText [{insert:"Hi "}, {insert:"there", attributes:{bold:{}, link:{href:"https://x.example/"}}}]` then
  `<mention email="a@example.com" label="A">` (its null `id` is absent).

Safety rules for anyone writing the Y doc outside the editor (server writers, import, restore):

- Write only node and mark names, and required attrs, that the deployed editor's schema knows. y-prosemirror
  **deletes** an element it cannot build (unknown node name), and the editor runs with Tiptap's content check on so
  a client that meets unknown content stops syncing instead of deleting it; both are reasons never to deploy a server
  schema ahead of the client schema.
- Content that violates a content expression is still built by y-prosemirror (it uses `schema.node`, which does
  not check content), so the server validates with `validate` before `write_y`.
- Never write a `ychange` attribute (y-prosemirror reserves it for snapshot diffs).

## Exports

```ts
import {
  schemaJson, SCHEMA_VERSION, FRAGMENT, BLOCK_ID_ATTR, BLOCK_ID_RE, BLOCK_ID_TYPES,
  nodeSpec, markSpec, defaultAttrs, newBlockId, pmSchema, buildPmSchema, attrError, urlAllowed,
  nodeAttrs, markAttrs, NODE_NAMES, MARK_NAMES,
} from "app/src/modules/docs/schema";
import type { DocJSON, NodeJSON, MarkJSON, NodeName, MarkName, NodeAttrsMap, MarkAttrsMap } from "app/src/modules/docs/schema";
```
