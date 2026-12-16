# Synthetic Confluence storage-format fixtures

Hand-written Confluence Cloud **storage format** bodies (the XHTML returned by `GET /wiki/api/v2/pages/{id}?body-format=storage`, field `body.storage.value`): an XHTML fragment with no root element, undeclared `ac:`/`ri:`/`at:` prefixes, HTML entities, CDATA in `ac:plain-text-body`.

**All content is synthetic**: a fictional "Widget Team" building the "Zorblax sprocket".
Space keys `WT`/`OPS`, account ids, Jira keys (`WID-*`), page ids and URLs (`widgetco.atlassian.net`, `example.com`) are made up.
The word "Zorblax" is a sentinel: it appears only in body text and free-text values (titles, file names, URLs, parameter text), never in macro, element, parameter or attribute names; census reports and snippets must never contain it, case-insensitively.
No real content belongs here.

Each `NN-name.xhtml` has a sibling `NN-name.expect.md` that states, in plain words, the intended mapping to the document schema (CONTRACT.md §5 nodes/marks) and which notes (`unmapped_macro`, `lossy`, `broken_ref`, `invalid`) the converter should emit.
They are the input spec for `omz_docmodel::from_confluence_storage`.

| File | Family |
|---|---|
| `00-tolerance` | parser robustness: HTML entities, `<br>`, split CDATA, unclosed span, comments, uppercase tags |
| `01-text-marks` | headings 1-6, bold/italic/underline/strike/code/sub/sup, text colour, highlight, align, br, hr, blockquote |
| `02-lists` | nested bullet/ordered lists, `ol start`, bare `li`, code in a list item |
| `03-tasks` | task lists (complete/incomplete), mentions, dates, page links, nested tasks, tasks in a cell |
| `04-tables` | header row/column, colspan/rowspan, cell highlight, colgroup widths, wide/full-width, numbered column, nested lists and tables, `chart` macro |
| `05-code` | `code` (language, title, linenumbers, collapse, firstline, theme), `noformat`, `pre`, inline code |
| `06-panels` | `info`/`note`/`tip`/`warning`, classic `panel` (bgColor/title/border), new-editor emoji panel, nested macro |
| `07-expand-toc-anchor` | `toc`, `expand` (nested, untitled), `anchor` + anchor links, `toc-zone` |
| `08-navigation-macros` | `children`, `pagetree`, `pagetreesearch`, `recently-updated`, `contributors`, `contributors-summary`, `livesearch`, `contentbylabel`, `blog-posts`, `tasks-report-macro`, `profile` |
| `09-excerpt-include` | `excerpt` (named, hidden), `excerpt-include`, `include`, vendor multi-excerpt |
| `10-status-jira` | `status` (all colours, subtle), `jira` single issue + JQL table + count, Jira smart link |
| `11-page-properties` | `details` (page properties) + `detailssummary` (report) |
| `12-attachments-media` | `attachments`, `view-file`, `viewpdf`, `viewxls`, `multimedia`, `widget` (YouTube/Loom/other), smart-link embeds, `gallery` |
| `13-diagrams-math` | `drawio`, `inc-drawio`, `gliffy`, `mermaid-cloud`, `mermaid-macro`, `plantuml`, `mathinline`, `mathblock`, `latex-formatting`, `eazy-math-inline` |
| `14-layouts` | `ac:layout` sections: single, two_equal, two_left_sidebar, two_right_sidebar, three_equal, three_with_sidebars, four_equal, fixed-width; breakout modes |
| `15-legacy-columns` | `section`/`column` macros (widths, >3 columns, orphan column), `div` macro |
| `16-images` | `ac:image` attachment/url, width/align/layout/caption/alt/thumbnail/border, inline image, other-page attachment, missing file, HTML `img` |
| `17-links-mentions` | `ac:link` to page (same/other space, body, broken), attachment, blog post, space, content id; user mentions; external/mailto/anchor/wiki/tiny/Jira/unsafe links; block/embed smart links |
| `18-emoticons-dates-placeholders` | classic emoticons, emoji (Unicode/custom), `time`, `ac:placeholder`, `ac:inline-comment-marker` |
| `19-adf-extensions` | `ac:adf-extension`: decision list, panels (note/success/error/custom), nested expand, unknown bodied extension |
| `20-html-unknown-roadmap` | `html`, `iframe`, unknown vendor macros (with/without body), legacy `ac:macro`, `unmigrated-wiki-markup`, `roadmap`, `space-details`, `create-from-template`, `loremipsum`, `quote` |
| `21-meeting-notes` | composite: the meeting-notes template |
| `22-test-report` | composite: an engineering test report |
