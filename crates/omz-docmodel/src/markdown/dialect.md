<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->
Markdown in and out: GitHub-flavoured markdown plus a few generic directives (remark-directive syntax).

`from_markdown` never fails: anything it does not understand stays text, and the result goes through `repair`, so it is always a valid `Doc`.
`to_markdown` writes plain GFM wherever GFM can express a node, and the directives below for the rest;
`from_markdown(to_markdown(doc))` gives `doc` back except for the lossy cases listed at the end.

# GFM

Paragraphs, ATX headings, `-` bullet lists, `1.` ordered lists (`start` honoured), task lists `- [ ]` / `- [x]` (a list mixing task and plain items is split), `>` blockquotes, fenced code (```` ```lang ```` → `language`), `---`, pipe tables, `**bold**`, `_italic_`, `~~strike~~`, `` `code` ``, `[text](href)`, `<https://…>` autolinks, hard breaks (`\` at the end of a line; two trailing spaces are accepted), `![alt](https://… "caption")` images.
GitHub alerts (`> [!WARNING]`) are read as panels.
An empty paragraph is written `&nbsp;`.

A link's `href` is kept exactly when the schema's URL rule allows it (`url_allowed`, cases `schema/url-cases.json`): an http, https, mailto, tel or omegastar URL, a same-origin path `/…` (not `//`, not `/\`) or a fragment `#…`, with no user name or password, space, control character or `\`.
Surrounding ASCII whitespace is dropped first (as `CommonMark` does) and non-ASCII whitespace inside the destination is percent-encoded (U+00A0 → `%C2%A0`, as `CommonMark` renderers and `marked` do; a `%` is never encoded again).
Any other link reads as its text; a refused image, card or embed leaves its alt text or label, else `Image (link removed)` / `Link (removed)` naming at most the host; the URL itself never becomes text (`from_markdown_noted` counts it).

Marks without a GFM form use a small HTML whitelist; every other tag is literal text:

```markdown
<u>underline</u> <sub>2</sub> <sup>2</sup> <mark>highlight</mark> <mark data-color="blue">blue</mark>
<span data-color="red">red text</span>
```

`<strong>`/`<b>`, `<em>`/`<i>` and `<s>`/`<del>` are read too; the writer uses them only where `**`, `_`/`*` or `~~` cannot open or close (for example bold that ends in punctuation right before a letter).
`<br>` is a hard break (the writer uses it inside headings and table cells).
Colours must be in the schema's colour enum.

# Directives

Attribute values are bare tokens or double-quoted strings.
In quoted values and `[labels]` a backslash escapes any character, `\n` is a newline, and the writer escapes `` ` ``, `$`, `[` and `]` so they never pair with markdown outside the directive, and `<` before a tag-like character, entity-like `&` and the `.` of `www.` / `:` of `x://` so a renderer with raw HTML and autolinks on shows them as text (see "Inert output").
A bare value GFM would autolink is quoted, except the node's own URL attrs (`url`, `src`).
Unknown attributes are ignored.
Unknown directive names stay literal text.

Containers (an outer fence has more colons than the fences nested in it):

```markdown
:::panel{kind=warning emoji="⚠️"}
Careful
:::

:::expand{title="Details"}
Hidden
:::

::::columns
:::column{width=50}
left
:::
:::column{width=50}
right
:::
::::

:::decisions
- [x] decided text
- [ ] undecided text
:::
```

Leaf blocks, each alone on its line:

```markdown
::toc{minLevel=1 maxLevel=3}
::children{pageId=019a8f2e-7c1d-7a3b-9c2e-0123456789ab depth=2}
::include{pageId=019a8f2e-7c1d-7a3b-9c2e-0123456789ab targetBlockId=pn1aaaaaaa}
::embed{url=https://www.youtube.com/watch?v=dQw4w9WgXcQ}
::card{url=https://example.com/}
::file{attachmentId=… blobId=… name=spec.pdf size=123456 mime=application/pdf}
::image{attachmentId=… blobId=… alt="A chart" caption="Figure 1" width=480 naturalWidth=1200 naturalHeight=800}
```

The embed provider is derived from the URL (an URL no provider accepts becomes a link card).
Images whose only attrs are `src`, `alt` and `caption` are written `![alt](src "caption")`.

Inline atoms:

```markdown
:mention[Ana Ruiz]{id=… email=ana@example.com}
:page[]{id=<pageId> block=<targetBlockId>}
:date[2026-11-13]
:status[In review]{tone=info}
:emoji[🚀]{name=rocket}  (and known shortcodes such as :rocket:)
:entity[PO-1042]{kind=procurement.order id=PO-1042}
$E = mc^2$  (or :math{latex="…"} when the LaTeX has `$`, edge spaces, unbalanced braces or markup)
```

A page link's label is never stored (titles resolve per viewer);
`MarkdownOpts::page_title` fills it on output.
"Markup" is what a renderer without math would read in `$…$`: a tag-like `<`, a backtick, `[` or `]`, a bare URL.
Block math is `$$` / LaTeX / `$$` on three lines, or a ```` ```math ```` fence when the LaTeX spans lines or could read as markdown or markup.
Mermaid is a ```` ```mermaid ```` fence.

Complex tables (a merged, sized or coloured cell, a cell holding anything but one paragraph, a header column, a non-header first row, ragged rows or mixed alignment in a column) use `::tr` rows of `th`/`td` cell containers:

```markdown
::::table{numbered=true layout=wide}
::tr
:::th{colwidth=160}
Name
:::
:::th
Value
:::
::tr
:::td{colspan=2 colwidth=160,240 background=green}
merged
:::
::::
```

# Block ids and hidden attributes

With `MarkdownOpts::block_ids`, `<!-- b:ID -->` precedes every block that has a blockId.
A list, task or decision item carries its comment at the start of its first line, holding the item id and then the id of its first paragraph: `- <!-- b:li1aaaaaaa b:p2aaaaaaaa --> one`.
`CommonMark` reads the rest of a line that starts with a comment as raw HTML, so when the paragraph could hold a tag (a tag-like `<` in its text, code, an atom or a link) a bullet or ordered item's text starts on the next line: `- <!-- b:li1aaaaaaa b:p2aaaaaaaa -->` then `  \<b> one`; the reader drops a line break right after a leading comment.
Cell paragraphs of pipe tables have no ids.
`from_markdown` puts the ids back on the blocks that follow (ids must match `^[A-Za-z0-9_-]{6,64}$`; invalid or duplicate ids get fresh ones), so an agent can read with ids, edit, and write back with block identity kept.

The same comment carries attributes markdown cannot show: `align` (`textAlign`) and `indent` of paragraphs and headings, `title`/`wrap`/`lineNumbers` of code blocks, `numbered`/`layout` of pipe tables and `type` of ordered lists, e.g.
`<!-- b:abc123defg align=center indent=1 -->`.
Without block ids the comment is written only when there is such an attribute: `<!-- align=center -->`.
Other HTML comments are literal text.

# Escaping

Escaping is contextual and minimal: `2 * 3 * 4`, `snake_case` and `AT&T` stay as they are; only characters that would change meaning get a backslash (emphasis runs that could open or close, every `[`, `<` before a tag-like character, entity-like `&`, `$` when the block has math or two dollars or sits in a directive container, block syntax at a line start, `:` before a directive or a known shortcode (also one the next atom or link would complete: `\:date` before `[x](…)`), `(` right after an atom's `]`, the `.` of `www.` and the `:` of `x://` (GFM autolinks), and `::`/`:::` at a line start).
Leading and trailing spaces that markdown would strip are written as `&#32;`.
Raw HTML blocks and unknown directives in the input stay literal text.
A paragraph whose first line would read as a link reference definition (`[label]:`, e.g. a link whose code text has `]:`) starts with its comment on the same line, or `<!-- indent=0 -->` when it has none; when it could hold a tag, its comment keeps its own line and the text starts with `<u></u>` (inline HTML that opens no HTML block; the reader reads it as nothing).

# Inert output

`to_markdown` output, rendered by a `CommonMark` renderer with raw HTML and GFM extensions on (pulldown-cmark with tables, task lists, strikethrough and GFM), holds no HTML element but the dialect's own (`<u>`, `<sub>`, `<sup>`, `<mark>`, `<span data-color>`, `<strong>`, `<em>`, `<s>`, `<br>`, comments that cannot end early) and no link or image but the document's: typed `<script>`, `<img onerror>`, `<javascript:…>`, `[x](javascript:…)` and `www.`/`https://` text stay text in every position (`tests/markdown_inert.rs`).
Not covered: GFM email autolinks (`a@b.co` becomes a `mailto:` link) and renderers that link bare domains (markdown-it linkify's `fuzzyLink`).

# Lossy cases

Everything else round-trips exactly.
These are the documented differences after `json → markdown → json`:

- Whitespace at the start or end of a bold, italic or strike span moves outside the span (whitespace-only spans lose the mark).
- A `codeBlock` with language `mermaid` reads back as a `diagram`, with language `math` as a `mathBlock`.
- Cell paragraphs of pipe tables get fresh block ids.
- A newline inside a text node becomes a `hardBreak`; marks on a `hardBreak` and the `code` mark on an inline atom are dropped.
  A paragraph or decision holding one lone `hardBreak` reads back empty (except in pipe-table cells).
- An empty mention, entity or emoji label reads back as `null`.

# Limits and hostile input

`from_markdown` always returns a document `validate` accepts, in time and memory linear in the input:

- Input past 32 MiB (twice `MAX_TEXT`) is cut; text past `MAX_TEXT` in total is cut.
- Pipe tables: a delimiter row wider than 1000 columns is not a table (its lines stay text); all pipe tables of a page may have `MAX_NODES / 2` cells, padded ones included, and the rows past that end the table and stay text.
  Wider tables are written as `:::table` directives.
- Past about `MAX_NODES` nodes, inline content degrades to plain text and further blocks are collected into one last paragraph of their text.
  Link and image URLs and captions share a `MAX_TEXT` budget; past it they are dropped (the text stays).
- The reader marks directives and block-id comments with the private-use character U+10FFFD; occurrences in the input are escaped first, so any text, private-use characters included, round-trips.

# Write-back

An agent that read a page as markdown writes it back with `from_markdown_onto` (see the README, "Agent write-back"): blocks it did not change are kept as stored and ids stay with their blocks.
Without a base the write-back is two-way: a block the agent wrote differently from the current page takes the agent's version, even when the difference is a human edit made after the agent read the page.
That is by design for `overwrite: true` (the caller asked for the agent's page to win); stale writes without it are refused by the server's `base_rev` check.

