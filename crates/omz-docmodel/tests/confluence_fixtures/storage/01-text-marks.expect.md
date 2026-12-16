# 01-text-marks

- `h1`..`h6` → `heading` level 1-6 (the `local-id` attribute may seed the heading `id`/`blockId`).
- `strong`/`b` → `bold`; `em`/`i` → `italic`; `u` → `underline`; `s`/`del` → `strike`; `code` → `code` mark;
  `sub`/`sup` → `subscript`/`superscript`. Nested marks combine (bold+italic, bold+code).
- `span style="color: …"` → `textColor` mark with the nearest palette token (rgb(191,38,0) → red,
  rgb(0,101,255) → blue, rgb(54,179,126) → green, `var(--ds-text-accent-purple, …)` → purple); unknown colours →
  nearest token + a `lossy` note.
- `span style="background-color: …"` → `highlight` mark (nearest token).
- `p style="text-align: center|right"` → `paragraph` with `align`.
- `br` → `hardBreak`; `hr` → `horizontalRule`; `blockquote` → `blockquote` > `paragraph`.
- Entities (`&nbsp;`, `&mdash;`, `&hellip;`, `&ldquo;`, `&plusmn;`, `&deg;`, `&asymp;`, `&times;`) decode to their
  characters; `&nbsp;` stays U+00A0 (or a plain space; either is fine for text comparison).
- The empty `<p />` is dropped (or kept as an empty paragraph); it must not break conversion.
