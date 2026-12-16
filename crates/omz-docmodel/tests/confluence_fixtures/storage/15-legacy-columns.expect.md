# 15-legacy-columns

- `section` with 2-3 `column` children → `columns` with one `column` per macro; `width` `30%`/`70%` → column
  widths (fractions); `px` widths → equal widths + `lossy` note; `border` dropped.
- A section with more than 3 columns → rows of two or three `columns` (here 2+2) + `lossy` note
  `section.columns` (schema allows 2-3).
- A `column` outside any `section` → its body unwrapped + `lossy` note `column.orphan`.
- `div` macro → body unwrapped, `class` dropped, `unmapped_macro` note `div` (no visible loss).
- Panels/lists inside columns keep their mappings.
