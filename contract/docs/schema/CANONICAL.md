<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->
# Canonical static HTML (the contract with the server's `to_html`)

`<DocStatic>` is the authority for how a document looks without the editor: it is parity-tested against the live editor (`parity.test.tsx`).
The server (`omegastar-docmodel::to_html`, owned by docs-model) renders the same structure so one content stylesheet (`styles/doc.css` and its imports, `styles/embed.css`, `print.css`) serves the app, exports, `format=html` reads and PDF.
The two agree on the **canonical form** defined by `canonical.ts`:

- `schema/fixtures/every-node.static.html`: `renderToStaticMarkup(<DocStatic doc={every} width="narrow"/>)`, no services (stale check: `golden.test.tsx`).
- `schema/fixtures/every-node.canonical.html`: `canonicalize()` of that (stale check: `canonical.test.tsx`).
  The server's HTML for the every-node fixture, canonicalized the same way, must equal this file.
- `schema/fixtures/every-node.json.sha256`: the sha256 of the fixture both goldens were rendered from (`sha256sum -c` format;
  `golden.test.tsx` fails when it does not match). docs-model checks its copy against it.
- `schema/fixtures/unknown-node.{json,canonical.html,json.sha256}`: nodes and a mark this schema does not know (top level, in a list item, in a table cell, inline; not schema-valid on purpose), no services.
- `schema/fixtures/image-sized.{json,canonical.html,json.sha256}`: images with and without a stored size, rendered with a file URL service answering `/files/<attachmentId>` (the server: `attachment_url` = `/files/{id}`).
- Regenerate all of them after a deliberate DOM or fixture change, in the same commit as any edit to this file: `UPDATE_GOLDEN=1 npx vitest run src/docs/editor/static/{golden,canonical,fixtures}.test.tsx`

## Canonicalization

1. Remove with their subtree: `img.ProseMirror-separator` (zero-size cursor hack), every `<svg>` (icon bodies; the sized glyph span stays, empty), `.os-code-actions > button` (copy/wrap chrome; the empty span stays).
2. Drop attributes: `as`, `contenteditable`, `spellcheck`, `translate`, `draggable`, `data-static`, `data-node-view-wrapper`, `data-node-view-content`, `data-node-view-content-react`.
3. Drop classes: `react-renderer`, `tiptap`, `ProseMirror` (but keep `ProseMirror-trailingBreak`: it is a real `<br>` that gives empty textblocks their height).
4. Drop the `white-space` style property (the stylesheet sets white-space for content and chrome); remove `style` when nothing is left.
5. Everything else is kept: elements, text (no whitespace is added between tags), `os-*` classes, `os-doc` and the width class, `os-doc-body`, `node-<type>` + `os-node` on node-view wrappers, the plain `<div>` inside node-view content holes (rules like `.os-panel-body > div > * + *` depend on it), `data-block-id`, `data-type`, every `data-*` content attribute, `id`, `href`/`target`/`rel`, `aria-*`, `role`, `title`, `colspan`/`rowspan`, `start`, `datetime`, input `type`/`checked`/`value`/`placeholder`/`readonly`, and the remaining styles (`col` widths, table width, image frame width, `aspect-ratio`, column `flex`, embed `padding-bottom`, `text-align`, `display: none` on a closed expand body, the code block's `--os-ln` line-number width).
6. Serialization: attribute names lower-case and sorted;
   `class` tokens sorted;
   `style` declarations `prop: value` sorted and joined with `;
   `; void elements without a closing tag; text escapes `& < >`, attribute values also `"`.

The honesty check (`canonical.test.tsx`) parses the content stylesheets and fails when a class or attribute name used in one of their selectors appears in DocStatic's markup but not in the canonical form.
Exempt: selectors that only match live-editor states (`[contenteditable="true"]`, `.ProseMirror-selectednode`/`-focused`/`-gapcursor`/ `-hideselection`, `.is-editor-empty`, `[data-readonly]`), selectors on dropped chrome (`.os-code-actions …`), and `.ProseMirror-separator`.
Editor chrome stylesheets (`editor.css`, `ui.css`, `impl/features/*/*.css`) are not content and may key on Tiptap internals.

## Rules both sides follow

- A link mark whose href fails `schema/url.ts` (cases: `schema/url-cases.json`) renders its text only: no `<a>`.
- A node whose type the schema does not know (written by a newer client) renders as exactly `<div class="os-unknown">Content this version cannot show</div>` among blocks, or `<span class="os-unknown">Content this version cannot show</span>` inside a textblock: none of its attributes, none of its content.
  A mark the schema does not know is dropped (its text renders plain).
- An emoji without a character is `span.os-emoji.is-empty` showing `▫`; with a character (even `▫`) no `is-empty`, so the text reads back as the character.
- The embed poster's frame ratio (`embedInfo.ts`) and label (`embedLabels.ts`, lazy) come from the stored `provider`; the URL is parsed only on click.
  Never an `<iframe>` before a click.
  Players (`youtube`, `loom`: `video: true`) keep the frame-size poster (`button.os-embed-play` with glyph, label, host) and the foot.
  Every other provider is a compact row with no foot: `div.os-embed.is-row > div.os-embed-frame` (no style) `> div.os-embed-row` holding `span.os-embed-row-glyph`, `span.os-embed-poster-text` (`<b>` label, `<span>` host), `a.os-embed-row-open[href]` "Open" and `button.os-embed-play` "Load" (`aria-label="Load <label>"`);
  Load opens the full frame.
- External images load over https only, and only through the host (client `services.fileUrl`, server `image_proxy`); never the third-party URL itself.
- An image with a stored size: the `<img>` carries `width`/`height` and `style="aspect-ratio: <naturalWidth> /
  <naturalHeight>"` (no `auto`), so its box is that shape before and after the file loads; without a stored size,
  neither.

## Values the server may differ on

| What | Client (no services) | Server |
|---|---|---|
| `pageLink` title text | `…` until resolved | the resolved title, else `Linked page` |
| `pageLink` / `include` href | `#pg-<pageId>` | the page URL, `#b-<targetBlockId>` appended when set |
| `image` | `div.os-image-missing` without a URL; `div.os-image-missing.is-pending` (host + "Open original") for an https `src` the host has not signed yet | `<img src>` from the attachment URL, or the https `src` through `image_proxy` |
| `file` download | `a.os-file-action[href][download]` only with a `fileUrl` service (none in the fixture) | always, to the attachment URL |
| node attrs the view does not show | not written | kebab-case `data-*` on the view element (list: docmodel `src/html/DIFFERENCES.md`), so `from_html` reads the page back exactly |
| `linkCard` variant | from the `unfurl` answer (no services: `data-variant="text"`) | always `data-variant="text"` (no unfurl on the server) |
| `childPages` | the list once `services.childPages` answers, else the placeholder | always the placeholder |
| non-heading block ids | no `id` | `id="b-<blockId>"` with the `anchors` option (headings always `id="h-<blockId>"`) |
| comment highlights | `span.os-comment[data-thread]` only when the host passes `highlights` | never |
| closed `expand` body | `style="display: none"` | may be open (no style); print opens it anyway |
| task checkbox | `<input type="checkbox">` | may add `disabled` |
| `expand` title | `<input class="os-expand-title" readonly value>` | may be `<span class="os-expand-title">` |
| inline icons | empty glyph spans | the same, or the same SVGs (they are dropped) |
| `include` head title | `Included page` | the page title, or `Restricted page` without access |
| `include` body | empty `.os-include-body` (its notices and content load in a lazy chunk) | empty, or the included content (canonical form of that page's body) |
| `code` with line numbers | `div.os-code-lines` spans holding `" "` | the same; wrap on: the line text per span |
| `math` / `diagram` output | `span.os-math-src` / `pre.os-diagram-src` (source text) | the same (KaTeX/mermaid run client-side only; their output's styles, `styles/render.css`, load with them) |
| `embed` poster title | shown when `unfurl` answers (a row then reads `<b>` title, `<span>` label · host) | none (no unfurl on the server) |
| `embed` player thumbnail | `img.os-embed-thumb` in `div.os-embed-poster.has-thumb` when `unfurl` gives an image the host proxies | none |
| `date` text | viewer's locale (`en-US` in the fixture) | `en-US` `Mon D, YYYY` |

Anything else that differs is a bug on one side: fix it there, or change the DOM here and regenerate.
