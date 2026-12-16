# 21-meeting-notes (composite: the Confluence "Meeting notes" template)

Combines families already described; this file checks they compose.

- `time` → `date`; participant list of `ri:user` links → `bulletList` of `mention`s.
- Discussion table → `table` with header row; `colgroup` widths → `colwidth`; inside cells: `mention`, `status`
  (tone error), `jira` → link to WID-101, bullet list in a cell; `ac:placeholder` in a cell → dropped (cell keeps
  an empty paragraph).
- Action items → `taskList` (one checked) with `mention` + `date` inside the item.
- Decisions (`ac:adf-extension` decision list) → as in 19 (task list or decision bullets + `lossy` note); the
  `ac:adf-fallback` copy is not converted.
