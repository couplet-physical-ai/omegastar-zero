# 06-panels

Macro counts (exact, used by tests): `info` 2, `note` 1, `tip` 1, `warning` 1, `panel` 2, `code` 1 (nested in info).

- `info` → `panel` kind `info`; `note` → `panel` kind `note`; `tip` → `panel` kind `tip`; `warning` → `panel`
  kind `warning`. The body (`ac:rich-text-body`) becomes the panel content.
- `title` parameter → a bold first `paragraph` inside the panel (the panel node has no title attr) — or a panel
  `title` attr if docs-editor adds one; `icon=false` → dropped (no note).
- `panel` macro (classic, with `bgColor`/`titleBGColor`/`borderStyle`/`borderColor`/`borderWidth`/`title`) →
  `panel` whose kind shows the `bgColor` family (blue `info`, purple `note`, teal `tip`, green `success`, yellow
  `warning`, red `error`; gray, white or none → `note`) + title paragraph; panels render with a coloured head, never
  a coloured border. Title colours, borders and a colour with no kind of its own → one `lossy` note `panel.style`.
  Here `#FFFAE6` → `warning`.
- `panel` with `panelIcon`/`panelIconText` (new-editor custom panel) → `panel` with `emoji` = the icon text
  (`🚀`); `bgColor` `#E3FCEF` → kind `success` (exact, no note).
- A `code` macro inside an `info` body → `codeBlock` inside the `panel`.
