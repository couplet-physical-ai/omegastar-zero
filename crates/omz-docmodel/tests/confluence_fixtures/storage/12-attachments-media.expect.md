# 12-attachments-media

- `attachments` macro → no list node: Omega Star shows page attachments in the Info rail. Emit nothing (or a
  small paragraph "Attachments: see the page's files") + `lossy` note `attachments` (patterns/sort dropped).
- `view-file` / `viewpdf` / `viewxls` / `viewppt` / `viewdoc` with `name` = `ri:attachment` → `file` node
  (`attachmentId`/`blobId` from `Resolver.attachment_target` at load pass 2; name = filename). Missing attachment
  → `file` with the name only + `broken_ref` `attachment`. `height`/`sheets` dropped.
- `multimedia` with an attachment → `file` (video mime; the client can play it) + `lossy` note
  `multimedia.player` (width/height/autostart dropped).
- `widget` with `ri:url` → `embed` when the host is allow-listed (YouTube, Loom), else `linkCard` (vimeo.example.com
  → `linkCard`).
- `a data-card-appearance="embed"` → `embed` (Loom); `data-card-appearance="block"` → `linkCard` (Google Sheets
  could be `embed` per the allow-list — docs-model decides; record which).
- `gallery` → a sequence of `image` nodes for the included (or all image) attachments, `columns` → `columns`
  layout optional; simplest acceptable mapping: images in order + `lossy` note `gallery`. Empty `gallery` (no
  params) = all image attachments of the page.
