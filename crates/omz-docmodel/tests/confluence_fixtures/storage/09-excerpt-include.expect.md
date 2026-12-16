# 09-excerpt-include

- `excerpt` (unnamed, visible) → its body content inline in the page (unwrapped); the blocks get a recorded
  excerpt marker (`SourceExcerpt { name, block_id }` → first blockId; `name: None` for the unnamed excerpt) so
  includes can target them. `excerpt-include` without a name uses the default excerpt = the first unnamed
  (`None`), else the first excerpt; a target with no excerpt becomes a `pageLink` + note.
  `hidden=true` → content still kept (Omega Star has no hidden blocks) inside an `expand` titled "Excerpt" or kept
  as-is + `lossy` note `excerpt.hidden`.
- `excerpt-include` → `include` node with `pageId` (resolved via `page_by_title`, `ri:space-key` when present) and
  `targetBlockId` of the source page's excerpt marker when resolvable at load pass 2; `nopanel` dropped.
- `include` (whole page) → `include` with `pageId` and no `blockId`.
- Unresolvable page (`Page that does not exist`) → fallback paragraph "[Included page not found]" +
  `broken_ref` note `page`.
- `multiexcerpt-macro` / `multiexcerpt-include-macro` (vendor) → treat like `excerpt` / `excerpt-include`
  (named) if docs-model wants; otherwise body kept + `unmapped_macro` note.
