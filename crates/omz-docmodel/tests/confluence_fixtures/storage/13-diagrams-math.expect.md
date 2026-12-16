# 13-diagrams-math

- `drawio` → `image` of the PNG preview attachment `<diagramName>.png` (falls back to `<diagramDisplayName>.png`)
  + `file` node for the source attachment `<diagramName>` / `<diagramName>.drawio` so it can be re-edited.
  `width`/`height` → image `width`; all other params dropped (no note). Missing preview → `file` only +
  `broken_ref` `attachment`.
- `inc-drawio` (diagram included from another page `pageId`) → `image` of that page's preview attachment
  (resolve by page id at load) + `lossy` note `inc-drawio`; unresolvable → `pageLink` + note.
- `gliffy` → `image` of the `<name>.png` preview attachment + `file` of the `<name>` source attachment;
  `size`/`pagePin` dropped.
- `mermaid-cloud` (source stored as an attachment `<filename>.mmd`/`<filename>`) → `diagram` node with the
  attachment text as mermaid source when available at load, else `image` of the PNG preview + note.
- `mermaid-macro` (inline source in `ac:plain-text-body`) → `diagram` with that source.
- `plantuml` → `codeBlock` language `plantuml` + `unmapped_macro` note (no PlantUML renderer).
- `mathinline` (`body` param) → inline `math` with that LaTeX; `mathblock` (CDATA body) → block `math`;
  `latex-formatting` → block `math`; `eazy-math-inline` (`equation` param) → inline `math`.
  `alignment` dropped.
