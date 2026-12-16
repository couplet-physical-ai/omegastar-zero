# 26-snapshots (view fixture)

`export_view` keeps no `data-macro-name`, so dynamic macros are matched to their output by root class and order
(`crates/omegastar-docmodel/src/confluence/rendered.rs`), and computed output by root class too.

- `recently-updated` → a static copy of the view's list: one `bulletList` item per update, the page as a link to
  the wiki URL (resolved to the imported page), the meta line as text with the person as a `mention`; the hidden
  parameters, icons and the "More" link are controls and are dropped.
- `blog-posts` → nothing: the view shows only the empty-state prompt (`macro-blank-experience`) and a button.
- `contributors` → a paragraph with a `mention` per person (account id from the profile URL).
- `contentbylabel` → its title heading (the `h3` right before the list) and the list of page links.
- `listlabels` → the label index as nested lists; label links stay links to the Confluence label page.
- `livesearch` → dropped, `lossy` `search.box`.
- `toc` → `toc`; its rendered list (`div.toc-macro`) is computed output, left out of recall.
- `time` reads as its `datetime` on both sides; `zorblax-notes.md` (page-relative) resolves against the page URL.
- No `unmapped_macro` note; recall = 1.0.
