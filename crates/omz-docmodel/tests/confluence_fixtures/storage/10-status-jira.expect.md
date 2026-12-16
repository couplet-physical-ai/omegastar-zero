# 10-status-jira

Macro counts (exact, used by tests): `status` 7 (one inside a table), `jira` 4.

- `status` → inline `status` node: text = `title`, tone from `colour`: Green → success, Yellow → warning,
  Red → error, Blue → info, Purple → discovery/neutral (nearest tone), missing → neutral. `subtle=true` → dropped
  (or a `subtle` attr if the schema has one).
- `jira` with `key` → inline `linkCard` (or `link` mark when inline in a sentence) to
  `https://<jira site>/browse/WID-101`; the Jira base URL comes from the Confluence site (`Resolver.site_base`,
  same Atlassian host) — `server`/`serverId` dropped. `showSummary=false` → plain link text = key.
- `jira` with `jqlQuery` (issue table) → `linkCard` to `https://<site>/issues/?jql=<urlencoded JQL>` titled with
  the JQL, + `lossy` note `jira.table` (the rendered table is not migrated); `count=true` → same, note
  `jira.count`.
- `a href=".../browse/WID-103" data-card-appearance="inline"` → `link` mark (or inline `linkCard`);
  `data-card-appearance="block"` → `linkCard` block; `"embed"` → `embed` when the provider is allow-listed,
  else `linkCard`.
