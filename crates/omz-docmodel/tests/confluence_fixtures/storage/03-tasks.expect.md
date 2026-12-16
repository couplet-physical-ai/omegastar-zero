# 03-tasks

- `ac:task-list` → `taskList`; `ac:task` → `taskItem` with `checked` = (`ac:task-status` == `complete`).
  `ac:task-id`/`ac:task-uuid` are dropped (the uuid may seed `blockId`). `ac:task-body` → the item's `paragraph`;
  the `span.placeholder-inline-tasks` wrapper is unwrapped.
- `ac:link > ri:user ri:account-id` → `mention` (email from `users.json` via `Resolver.email_by_account`; unknown
  account → `mention` with the account id kept in provenance + a `broken_ref` note named `user`).
- `<time datetime="2026-11-20"/>` → `date` inline node (`2026-11-20`).
- `ac:link > ri:page ri:content-title` (no space key = same space) → `pageLink` (target resolved via
  `page_by_title`; unresolved → plain text of the title + `broken_ref` note `page`).
- A task list nested inside a task body → nested `taskList` inside the `taskItem`.
- A task list inside a table cell → `taskList` inside `tableCell`.
