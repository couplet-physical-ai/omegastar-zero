# 17-links-mentions

- `ac:link > ri:page` (no space key → the current space; with `ri:space-key` → that space) → inline `pageLink`
  with the target's Omega Star `pageId` (via `page_by_title` then `page_target`; dry run: Confluence id). The
  title is never stored; a custom `ac:link-body`/`ac:plain-text-link-body` that differs from the title → keep it
  as the link text via a `link` mark to the page's deep link instead, or as `pageLink` + `lossy` note
  `link.body` — docs-model decides. `ac:card-appearance` dropped.
- Unresolvable page → text of the title (or body) + `broken_ref` note `page`.
- `ri:attachment` link → `link` mark to the attachment download route (or a `file` node when block-level), name
  as text; attachment on another page via nested `ri:page`.
- `ri:blog-post` → `pageLink` (blog posts import as pages); unresolvable → `broken_ref` `blog-post`.
- `ri:space` → `link` to the space home (`/app/docs/OPS`).
- `ri:content-entity ri:content-id` → `pageLink` by Confluence id (lookup `page_target`), else `broken_ref`.
- `ri:user ri:account-id` → `mention` with the person's email (`email_by_account`); unknown account →
  `broken_ref` `user` and text "@unknown user"; `ri:userkey` (Server-era) → same as unknown unless mapped.
- `a href` external (`https`, `mailto`) → `link` mark. `#anchor` → `link` to the matching heading `#h-<id>`.
  Absolute/relative/tiny links back into the Confluence site (`Resolver.site_base`, `/wiki/spaces/WT/pages/<id>`,
  `/wiki/x/<tiny>`) → `pageLink` when the page id resolves, else external `link` + `broken_ref` `url`.
  Jira URLs → `link`. `javascript:` → stripped (text only) + `invalid` note.
- `a data-card-appearance="block"` → `linkCard`; `"embed"` with an allow-listed provider (Figma) → `embed`.
