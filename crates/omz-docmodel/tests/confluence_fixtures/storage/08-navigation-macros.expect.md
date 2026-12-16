# 08-navigation-macros

- `children` (no `page` param, or `all`/`depth`/`sort`/`style`/`excerptType`) → `childPages` (depth param kept if
  the schema has it; other params dropped, `lossy` note `children.params` when non-default).
- `children` with `page` = another page → `childPages` cannot point elsewhere in v1: emit a `pageLink` to that page
  + note `lossy` `children.page` (or a `childPages` attr `pageId` if docs-model adds one).
- Self-closing `children` (no params) → `childPages`.
- `pagetree` (root `@self`) → `childPages` (depth: all) + `lossy` note `pagetree`; `pagetreesearch` → dropped +
  `unmapped_macro` (Omega Star has sidebar search).
- `recently-updated`, `contributors`, `contributors-summary`, `blog-posts`, `tasks-report-macro`,
  `contentbylabel`, `profile` → dynamic report macros with no node: without the page's view (this fixture) a
  fallback `paragraph` naming the macro (e.g. "[recently-updated macro — not migrated]") + `unmapped_macro` note;
  with the view, `recently-updated`, `contributors`, `blog-posts`, `contentbylabel` and `listlabels` become a
  static copy of what it shows (`view/26-snapshots`). `profile` with a user → `mention` + note.
- `livesearch` → dropped + `lossy` note `search.box` (Omega Star search is in the sidebar).
- `ri:space` inside a parameter, `ri:page ri:content-title="@self"` → no link node (parameters only).
