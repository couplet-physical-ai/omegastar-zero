# 02-lists

- `ul` → `bulletList` > `listItem` > `paragraph` (+ nested lists inside the same `listItem`, to depth 3).
- `ol` → `orderedList`; `ol start="4"` → `orderedList` with `start: 4` (if the schema has no `start` attr, keep
  order and add a `lossy` note).
- An `li` with bare inline content (no `<p>`) gets a wrapping `paragraph`.
- A `code` macro inside a list item → `codeBlock` (language `bash`) as a block inside that `listItem`.
- `a href` inside a list item → `link` mark.
