# 05-code

- `code` macro → `codeBlock` with `language` (Confluence names → our language ids: `python`, `yaml`, `sql`,
  `bash`; unknown → `null` + no note), `title` param → `title`, CDATA body verbatim (trailing newline trimmed).
- `linenumbers`, `firstline`, `theme` → dropped (`linenumbers`/`firstline` may become a `lossy` note).
  `collapse=true` → wrap the `codeBlock` in an `expand` titled with the code title (or "Code"), or keep the code
  block and note `lossy` `code.collapse` — docs-model chooses; record which.
- No language → `codeBlock` with `language: null`. `&`, `<` inside CDATA stay literal.
- `noformat` → `codeBlock` with `language: null` (plain text), `nopanel` dropped.
- `pre` → `codeBlock` (`language: null`), entities decoded, whitespace kept.
- Inline `code` element → `code` mark.
