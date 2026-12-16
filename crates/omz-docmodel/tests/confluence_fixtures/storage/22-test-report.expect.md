# 22-test-report (composite: an engineering test report)

Checks composition of: page properties (`details` → table), `status` in a cell, `toc`, `ac:layout` two_equal
(→ `columns`) and single+wide (→ blocks + page width hint `wide`), `ac:image` with caption inside a column,
`drawio` (→ `image` preview + `file` source), table with numbered column + highlight + `sup` + emoticons,
`expand` containing `code` (→ `codeBlock` python, title `analyse.py`) and `view-file` (→ `file`), `warning`
panel containing a `pageLink`, `jira` JQL (→ `linkCard` + `lossy`), and a task list. Every block inside the
layout cells keeps its mapping; nothing is duplicated or dropped silently.
