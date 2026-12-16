# 19-adf-extensions

`ac:adf-extension` wraps an ADF node the storage format has no element for, plus an `ac:adf-fallback` HTML
rendering. Rule: map known `ac:adf-node type`s; otherwise convert the `ac:adf-fallback` content as ordinary HTML
and note `unmapped_macro` `adf:<type>`. Never convert both (duplicate text).

- `decision-list` > `decision-item` (`state` DECIDED/UNDECIDED, `ac:adf-content` text) → `taskList` with
  `taskItem checked=true` for DECIDED (or a bullet list prefixed "Decision:") + `lossy` note `decision-list`
  (the schema has no decision node). `local-id` → `blockId` seed.
- `panel` with `panel-type` `info|note|tip|warning|error|success` → `panel` kind = that type; `custom` → `panel`
  of the kind showing `panel-color` (as the classic `panel`'s `bgColor`, `06-panels`) with `emoji` from
  `panel-icon-text`; `#fefae6` is off the palette → `warning` + `lossy` `panel.style`.
- `nested-expand` (`title` attr) → `expand` (inside the table cell).
- Unknown `bodied-extension` (`extension-key` vendor id) → fallback HTML converted (paragraph kept) +
  `unmapped_macro` `adf:bodied-extension` with the extension key in the detail.
