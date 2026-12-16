# 04-tables

- `table` → `table` > `tableRow` > `tableHeader` (for `th`) / `tableCell` (for `td`); every cell's content is
  blocks (wrap bare inline text in a `paragraph`).
- First row all `th` → header row; first column all `th` → header column (attrs on `table` if the schema carries
  them, else implied by `tableHeader` cells).
- `colspan`/`rowspan` → cell attrs; `colgroup > col style="width: Npx"` → `colwidth` (px; percentages → `lossy`
  note, drop the width).
- `data-highlight-colour` (`#e3fcef`, `#ffebe6`, `#deebff`, legacy names like `grey`) → cell `background` token
  (nearest palette entry).
- `data-layout="full-width"` → page `width: full` hint (or table width attr); `wide` → `wide`; `default` → none.
  `data-table-width` is informational (drop, no note).
- `data-number-column="true"` → table `numberedColumn` attr.
- `div.table-wrap` / classes `confluenceTh`/`confluenceTd`/`wrapped`/`relative-table` → unwrapped/ignored.
- Lists, mentions, anchor links (`ac:link ac:anchor`) inside cells keep their mappings; an anchor link →
  `link` mark to `#h-<heading id>` when the anchor matches a heading/anchor macro on the same page.
- A table nested in a cell: keep as a nested `table` if the schema allows, otherwise flatten the inner table to
  paragraphs ("inner 1 | inner 2") + `lossy` note `nested-table`.
- `chart` macro → no chart node: keep the data `table` from its body + note `unmapped_macro` `chart`.
