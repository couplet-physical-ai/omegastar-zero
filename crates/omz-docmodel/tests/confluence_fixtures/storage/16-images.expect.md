# 16-images

- `ac:image > ri:attachment` → `image` with `attachmentId`/`blobId` (from `Resolver.attachment_target` at load
  pass 2; dry run leaves it unset), `alt` = `ac:alt`, `width` = `ac:width` (px), `align` from `ac:align` /
  `ac:layout` (`center` → center, `align-start`/`wrap-left` → left, `align-end`/`wrap-right` → right,
  `full-width`/`wide` → full/wide width), `caption` from `ac:caption` text (marks inside the caption may be
  flattened to text + `lossy` note).
- `ac:thumbnail`, `ac:border`, `ac:original-*`, `ac:custom-width`, `ac:local-id` and `ac:adf-mark key="border"` →
  dropped (border may be a `lossy` note).
- `ac:image > ri:url` → `image` with the external `url` (served through the image proxy).
- An `ac:image` inside a paragraph (`ac:height="20"`) → still an `image` block after the paragraph (the schema has
  no inline images) + `lossy` note `image.inline`, or kept inline if docs-model adds inline images.
- `ri:attachment` with a nested `ri:page` → attachment of another page (resolve by that page's title; at load,
  that page's attachment id).
- Missing attachment (`missing-file.png`) → `image` without blob + `broken_ref` `attachment`.
- Plain HTML `<img src>` (pasted legacy content) → `image` with `url`, `alt`, `width`.
