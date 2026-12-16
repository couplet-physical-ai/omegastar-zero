# Editor features (M2)

Each feature is a folder here that exports `feature: Feature` (`types.ts`): Tiptap `extensions(ctx)` plus an
optional React `Overlay` mounted beside the editor while the page is visible. `index.ts` registers them.

## Ownership (one owner per file; never edit another feature's files)

| Feature | Folder | Also owns | What |
|---|---|---|---|
| format | `format/` | — | Bubble menu on selection, fixed toolbar (portal into `toolbarSlot`), link editor + link card + smart links, text colour + highlight pickers, alignment, indent, Mod-K rule, tooltips with shortcuts |
| blocks | `blocks/` | `../behaviour.ts` | Drag handles + block menu (turn into, duplicate, copy link to block, delete), markdown input rules for every block, the keymap table, keyboard shortcut sheet, find and replace, word count |
| slash | `slash/` | — | Slash menu: every block, fuzzy, recent first, keyboard; calls feature commands (`commands.ts`) |
| inline | `inline/` | `views/inline.tsx`, `styles/inline.css` | Mentions (`@`), page links (`[[` and the toolbar), entity links, emoji (`:` picker), dates (`//` + date picker), status lozenges (editor popover), inline math (`$…$` + editor) |
| rich | `rich/` | `views/blocks.tsx`, `views/katex.tsx`, `views/mermaid.tsx`, `styles/blocks.css`, `styles/render.css` | Panels (kind/emoji switch), expand, columns (2-3, widths, add/remove), toc, child pages, include picker, math blocks, mermaid diagrams (lazy), code blocks (language picker, copy, wrap, lazy highlighting), decisions |
| tables | `tables/` | `../domViews.ts` (`OsTableView`), `../../tableDom.ts`, `styles/tables.css` | Insert (grid picker), column resize, merge/split, header row/column, numbered column, cell background (tokens), sort, row/column add/delete, paste from spreadsheets (TSV/HTML) |
| media | `media/` | `views/media.tsx`, `styles/media.css`, `../../embeds.ts` | Image/file paste, drag-drop and picker upload with progress, image resize/align/caption/lightbox, files, embeds (allow-list, paste a URL), link cards (paste URL → card option) |

Shared, owned by the thread (ask the thread for changes): `../nodes.ts`, `../marks.ts`, `../extensions.ts`,
`../DocEditorImpl.tsx`, `../api.ts`, `../blockId.ts`, `../suggest/`, `../../ui/*`, `../../types.ts`,
`../../dom.ts`, `../../static/*`, `../../views/kit.tsx`, `../../views/registry.tsx`, `styles/doc.css`,
`styles/editor.css`, `styles/ui.css`, `commands.ts`, `index.ts`, `types.ts`.

## Rules

- **Commands, not imports.** Features talk through Tiptap commands listed in `commands.ts`. The owner implements
  its commands in an `Extension` (`addCommands`) with `declare module "@tiptap/core"` types; callers use
  `runCommand(editor, "osInsertPanel", "info")`. Never import another feature's files.
- **Suggestions** (`/`, `@`, `[[`, `:`, ...) use `../suggest` (`suggestExtension` + the one `SuggestOverlay`).
- **Popovers and menus** use `../../ui/Popover` and `../../ui/MenuList`, styles in `styles/ui.css` (classes
  `os-pop`, `os-menu*`, `os-ib`, `os-tb`, `os-field`, `os-swatch*`, `os-tip`). A feature's own chrome CSS goes in
  `<feature>/<feature>.css` imported by its `index.tsx`. Content CSS that DocStatic also needs goes in the
  feature's `styles/*.css` file (listed above).
- **Static parity.** Node views render the same DOM in DocStatic and in the editor (`views/*`, `ViewKit`). Editing
  chrome inside a node view renders only when `useKit().editable` (and must not change the node's box size, or
  must be absolutely positioned / a popover). Editing behaviour comes from the live kit's `edit` (`../viewEdit.tsx`),
  never from code in `views/*`, so static paint ships none of it. `static/parity.test.tsx` must stay green.
- **Keyboard first.** Every control is reachable by keyboard, has an accessible name, and shows its shortcut in
  its tooltip (`../../ui/keys.ts`). Esc closes the innermost open thing only (Popover claims Esc only while open).
- **Shortcuts** (contract §9): `Mod-K` = link only with a selection or inside a link, otherwise let the event
  through (the shell opens its palette; do not `preventDefault`). Inline code = `Mod-Shift-M`. Never bind
  `Mod-E`, `Mod-Shift-E`, `Mod-,`, `Mod-1..9`, `Mod-T/W/L/S/\`, `Ctrl-Alt-1..9` or `Mod-Shift-C` (app shortcuts).
- **Read-only** (`ctx.readOnly()`): no editing chrome, no input rules, no menus that change content. Find, copy
  link to block, the shortcut sheet and selection for comments still work.
- **`visible=false`**: overlays are unmounted; extensions must not run timers or network while hidden.
- **UI hard rules**: design tokens only (no raw colours except in `doc.css`'s content palette); no coloured
  borders, left rails, outlines or tinted callout boxes; state = small glyph/dot + the text colour of the status
  word; neutral hairlines/whitespace. Nothing animates while idle; short `--dur-*` transitions on direct
  interaction only, and none under reduced motion.
- **Performance**: heavy code (emoji data, highlight.js languages, KaTeX, mermaid) loads on first use with
  `import()`. `node src/modules/docs/editor/dev/size.mjs` must stay green (editor chunk ≤ 300 KB gz).
- **Tests**: vitest next to your files (`*.test.ts(x)`, jsdom). Cover input rules, commands and paste/keyboard
  behaviour you add; don't test what TypeScript proves.
