<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->

## `to_html` and the editor's canonical static HTML

`to_html` writes the markup of the editor's `<DocStatic>` in the canonical form of `contract/docs/schema/CANONICAL.md` (goldens: `schema/fixtures/every-node.canonical.html`, gate `tests/html_golden.rs`;
`image-sized.canonical.html`, gate `tests/image_sized.rs`).
Node views are `node-<type> os-node` wrappers (`div`, `span` for inline atoms, `li` for decision items) around the `os-<type>` view element; content holes keep their plain inner `<div>`; textblocks end in `<br class="ProseMirror-trailingBreak">` where `ProseMirror` puts one.
Never written: Tiptap/React internals (`react-renderer`, `data-node-view-*`, `as`, `contenteditable`, `spellcheck`, `draggable`, `translate`, `white-space` styles, `img.ProseMirror-separator`), editor buttons other than the expand toggle and the embed's Load button, and SVG icons (their glyph spans stay, empty).
The root keeps `DocStatic`'s `data-static="true"`.

## Rules both sides follow

- URLs: one rule, `url_allowed(value, schemes, relative)` (the editor's `schema/url.ts`, cases `schema/url-cases.json`, checked by `tests/url_cases.rs`), for every url attr in validate, repair, ops, markdown and HTML.
  Refused when any character is in U+0000–U+0020, U+007F–U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF or is `\`; nothing is trimmed or repaired.
  Then `relative` attrs (the link `href` only) take `#…` and `/…` (not `//`, not `/\`); otherwise only `scheme:` with a listed scheme (any case) and no user name or password in the authority.
  `maxLength` counts UTF-16 units.
  A link mark whose href fails renders its text only, no `<a>`.
- `from_html` drops surrounding TAB, LF, FF, CR, space and U+00A0 around an `href`/`src`/url before the rule (the editor's `htmlTrim`); a refused URL leaves the link text, the image alt, the card title or embed label, else a placeholder naming at most the host, and is counted in `from_html_noted`'s `ReadNotes`.
- Relative link hrefs are written as stored; with `base_url` a `/…` path becomes `{base}/…` (never guessed), so HTML that leaves the app (zip/print export, email) must pass an absolute `base_url`.
- Embeds: the poster's label and frame ratio come from the stored provider (`embedInfo.ts`), never an iframe.
  Players (`youtube`, `loom`) keep the frame-size poster (`button.os-embed-play` with glyph, label, host) and the foot; every other provider is the compact row `div.os-embed.is-row > div.os-embed-frame > div.os-embed-row` (glyph, label and host, `a.os-embed-row-open[href]` "Open", `button.os-embed-play` "Load"), no foot.
- Images never load from a third party: an attachment is an `<img>` of the attachment URL, an https `src` an `<img>` of the `image_proxy` answer when that is another URL; otherwise the pending box `div.os-image-missing.is-pending` (host, `a[href=src]` "Open original"), which `from_html` reads back.
- An `<img>` is always `loading="lazy" decoding="async"`; with a stored natural size it carries `width`/`height` and `style="aspect-ratio: W / H"` (positive integers only), without one none of them.
- An emoji without a character is `span.os-emoji.is-empty` showing `▫`; the class marks it, so an emoji whose character really is `▫` reads back as itself.
- A node type the schema does not know renders as the `os-unknown` placeholder ("Content this version cannot show"); only the server's page render sees one, a `Doc` never holds one.

## Server differences

Exactly CANONICAL.md's "Values the server may differ on" rows;
`tests/html_golden.rs` applies each one by name.

- `pageLink` title text: `page_title` answer, else "Linked page" (client "…").
- `pageLink` / `include` href: `{base}/d/{pageId}`, `#b-{targetBlockId}` appended when set (client `#pg-<id>`).
- `image`: `<img src>` from the attachment URL, or the https `src` through `image_proxy` (client without services: `div.os-image-missing`, or the pending box for an https `src`).
- `file` download: `a.os-file-action[href][download]` to the attachment URL, always; empty like the client's once its icon is dropped (the standalone sheet labels it "Download").
- node attrs the view does not show: kebab-case `data-*` on the view element, so `from_html` reads the page back exactly: `mention` `data-id`/`data-label`, `entityLink` `data-id`/`data-label`, `pageLink` and `include` `data-target-block-id` (+ `include` `data-page-id`), `image` `data-attachment-id`/`data-blob-id`/`data-width` (+ `data-src` unless the pending box links it, `data-natural-*` unless an `<img>` shows them, `data-alt` unless the `img` alt or the box's label shows it), `file` `data-attachment-id`/`data-blob-id`/`data-size`/`data-mime` (+ `data-name` for a file named "Untitled file"), `childPages` `data-page-id`/`data-depth`, `toc` `data-min-level`/`data-max-level`, `embed` `data-height`, `diagram` `data-kind`, `codeBlock` `data-title=""` (an empty title), `panel` `data-emoji`.
- `linkCard` variant: always `data-variant="text"` (no unfurl on the server).
- `childPages`: always the empty placeholder (the server does not list children).
- non-heading block ids: `id="b-<blockId>"` with `anchors: true` (headings always `id="h-<blockId>"`).
- comment highlights: never written.
- closed `expand` body: closed like the client's in fragments; open in the standalone page (`is-open`, `aria-expanded="true"`, no `display: none`).
- task checkbox: `disabled`.
- `expand` title: `span.os-expand-title` (client: a read-only `input`).
- inline icons: the same empty glyph spans.
- `include` head title: `page_title` answer, else "Included page".
- `include` body: always empty (the server does not inline the other page).
- `code` with line numbers: the same `div.os-code-lines` spans.
- `math` / `diagram` output: the same source text (`span.os-math-src`, `pre.os-diagram-src`).
- `embed` poster title: none (no unfurl on the server).
- `embed` player thumbnail: none.
- `date` text: always `en-US` (`Nov 13, 2026`).

## Options and guarantees

`page_title`, `entity_url` (default: the editor's own `#e-{kind}-{id}`), `attachment_url`, `image_proxy` and `base_url` only change hrefs, titles and image sources, never the document `from_html` reads back from the default output.
No scripts, iframes, event handlers or `<style>` (except the standalone page's own neutral sheet), ever.

## Reading HTML (`from_html`)

The tree is parse5's: the HTML5 tree construction algorithm, as a browser builds it (implied end tags, the implied `tbody`, the adoption agency for misnested formatting and links, foster parenting of content inside a table, raw text and RCDATA).
The input is parsed as a whole document in standards mode whatever its doctype says (`<table>` always closes an open `<p>`); the page's `html`, `head` and `body` count only for their attributes (a `body` style still marks the text).
Bounds: the input is cut at 64 MiB (on a character boundary), as before. HTML that needs more than 1,000,000 elements is refused with `too_large` (limit `MAX_HTML_ELEMENTS`). Elements nested deeper than 159 unwrap, and their content lands in the deepest one kept.
Dropped with their content: `script`, `style`, `template`, `iframe`, `noscript`, `noembed`, `noframes`, `textarea`, `title`, `svg`, `math`, `object`, `applet`, `audio`, `video`, `canvas`, `button`, `select`, `datalist`, `meter`, `output`, `progress`, `frameset`; comments and the void elements that carry nothing (`meta`, `link`, `wbr`, …).
`span.os-unknown` placeholders are counted on the same tree.

`to_html` writes a `pageLink` or `entityLink` chip that sits inside a link mark without its own `<a>` (icon and title spans in the view, `data-*` unchanged): HTML has no nested anchors, and a parser that splits them loses where the outer link ends.

Well-formed HTML reads exactly as in 0.2.5. Misnested or invalid HTML now reads as a browser parses it:

- A stray `</p>` (no open paragraph, e.g. after a block inside `<p>`) adds an empty paragraph: `<span>x</span></p>`.
- Text or elements directly inside a table (outside cells) move before the table instead of being lost: `<table>x<tr><td>a</td></tr></table>` reads `x` before the table.
- Table parts without a `<table>` (`td`, `th`, `tr`, `tbody`, `thead`, `tfoot`, `caption`, `colgroup`, `col`) are ignored and their content joins the text around them: `<td>a</td><td>b</td>` is one paragraph `ab`.
- A formatting element left open across a block or another end tag carries over to the text after it: `<b><i></b>x` reads `x` italic, `<p><b>a</p><p>b</p>` reads `b` bold.
- The end tag of an inline element is ignored while a block opened inside it is still open: in `<sup><ul><li>a</sup>x` the `x` stays in the list item.
- Any heading end tag closes the open heading: `<h2>a</h1>x` reads `x` after the heading.
- A link inside a link closes the outer one, and text after the inner link loses the outer link: `<a href=1>x<span>y<a href=2>z</a>w</span>v</a>` reads `wv` unlinked.
- `<li>` inside a heading or other block in a list item nests instead of starting the next item: `<ul><li><h2>a<li>b</h2></ul>` is one item.
- An HTML tag such as `<p>`, `<div>`, `<span>`, `<b>` or `<pre>` inside `<svg>` or `<math>` ends it, and what follows is read: `<svg><p>x</p></svg>` reads `x` (and a `span.os-unknown` there counts as a placeholder).
- `/>` on an element that is not void is ignored, so `<select/>`, `<video/>`, `<object/>`, `<button/>`, `<template/>` open that element and drop what follows up to its end tag: `<select/>x` reads nothing.
- `<image>` is read as `<img>`.
- `<frameset>` at the start of a page replaces its body: `<frameset>a</frameset>b` reads nothing.
- Every `<body>` tag adds its attributes to the one body and text after `</body>` stays in it: `<body>a</body>b<body style="font-weight:bold">c</body>` is one bold paragraph `abc`.
- Nesting deeper than 159 elements: the structure at the cut follows HTML5, e.g. 200 nested `<pre>` drop the newline at the start of their text.
- HTML that needs more than 1,000,000 elements, counting those the HTML5 algorithm adds, is refused with a `SchemaError` (`too_large`, limit 1,000,000). The Rust reader read it whole. 999,997 `<span></span>` followed by `x` still read as the paragraph `x`; 999,998 are refused.
