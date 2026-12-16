# 11-page-properties

- `details` (Page Properties) → its body `table` kept as a normal `table` (two columns: `tableHeader` key,
  `tableCell` value). Provenance records `page_properties: {id, keys}` so a future properties feature can lift
  them. `id` dropped. `hidden=true` → table kept (no hidden content in Omega Star) + `lossy` note
  `details.hidden`.
- Inside cells: `ri:user` → `mention`, `status` → `status`, `time` → `date`, `jira` → `link`/`linkCard`.
- `detailssummary` (Page Properties Report) → no live query node in v1: fallback `paragraph`
  "[Page properties report: label = zorblax-test-report — not migrated]" (structure only, no CQL text if it
  contains free text) + `unmapped_macro` note `detailssummary`. Optional richer mapping: a static `table` built
  at import time from the `details` tables of pages matching the CQL label (docs-model may skip this).
