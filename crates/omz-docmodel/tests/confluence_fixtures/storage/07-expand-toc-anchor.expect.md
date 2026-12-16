# 07-expand-toc-anchor

- `toc` → `toc` node (parameters `maxLevel`/`minLevel`/`style`/`type`/`outline`/`printable`/`exclude` dropped;
  `maxLevel`/`minLevel` may become attrs if the schema grows them; otherwise one `lossy` note `toc.params` only
  when a non-default value is present).
- `expand` → `expand` with `title` (missing title → "Click here to expand…" is Confluence's default; use an empty
  title or "Details"). Nested `expand` → nested `expand`.
- `anchor` macro → no node of its own: it becomes a `SourceAnchor { name, block_id, heading: false }` whose
  `block_id` is the block CONTAINING the macro (here the `Results` h1 that holds `ac:anchor results`), so
  `ac:link ac:anchor="results"` links as `#b-<that block id>`. Only real heading anchors (`heading: true`, from the
  heading text) link as `#h-<blockId>`. The inline `appendix-a` anchor is `heading: false` on its paragraph.
- `ac:link ac:anchor` + `ri:page` (anchor on another page) → `link` mark to that page's deep link with the anchor
  (or `pageLink` + anchor if the schema supports it); unresolved page → `broken_ref` `page`.
- `toc-zone` → content kept (unwrap), note `unmapped_macro` `toc-zone`.
- `noformat` inside an expand → `codeBlock` inside `expand`.
