# 14-layouts

- `ac:layout` → no node; each `ac:layout-section` maps by `ac:type`:
  - `single`, `fixed-width` → the cell's blocks inline at top level (no `columns`).
  - `two_equal` → `columns` with 2 `column`s (50/50).
  - `two_left_sidebar` → `columns` 2 (≈ 33/67); `two_right_sidebar` → 2 (≈ 67/33).
  - `three_equal` → 3 equal; `three_with_sidebars` → 3 (≈ 25/50/25).
  - `four_equal` / `five_equal` → schema allows 2-3 columns: rows of two or three `columns` (4 → 2+2,
    5 → 3+2), equal widths, + `lossy` note `layout.columns`. Inside another block: blocks in order.
- `ac:breakout-mode="wide"|"full-width"` → page `width` hint `wide`/`full` (largest wins) — reported, not a node.
- Content inside cells keeps its mapping (`toc`, `panel`, `table`, lists, headings).
