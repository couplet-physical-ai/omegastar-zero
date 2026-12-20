# Editor features

Each feature is a folder here that exports `feature: Feature` (`types.ts`).
A new block type needs more than a feature: `docs/build/docs-block-type.md` lists every file it touches.
A feature gives Tiptap `extensions(ctx)` and an optional React `Overlay`.
The overlay is mounted beside the editor while the page is visible.
`index.ts` registers them.

## Ownership

Each file has one feature as its owner.
A feature never edits the files of another.

| Feature | Folder | Also owns | What |
|---|---|---|---|
| format | `format/` | — | Bubble menu on selection, fixed toolbar (portal into `toolbarSlot`), link editor, link card, smart links, text colour and highlight pickers, alignment, indent, the Mod-K rule, tooltips with shortcuts |
| blocks | `blocks/` | `../behaviour.ts` | Drag handles, the block menu (turn into, duplicate, copy link to block, delete), markdown input rules for every block, the keymap table, the shortcut sheet, find and replace, word count |
| slash | `slash/` | — | Slash menu: every block, fuzzy, recent first, keyboard; calls feature commands (`commands.ts`) |
| inline | `inline/` | `views/inline.tsx`, `styles/inline.css` | Mentions (`@`), page links (`[[` and the toolbar), entity links, emoji (`:` picker), dates (`//` and a date picker), status lozenges (editor popover), inline math (`$…$` and an editor) |
| rich | `rich/` | `views/blocks.tsx`, `views/katex.tsx`, `views/mermaid.tsx`, `styles/blocks.css`, `styles/render.css` | Panels (kind and emoji switch), expand, columns (2 or 3, widths, add and remove), toc, child pages, include picker, math blocks, mermaid diagrams (lazy), code blocks (language picker, copy, wrap, lazy highlighting), decisions |
| tables | `tables/` | `../domViews.ts` (`OsTableView`), `../../tableDom.ts`, `styles/tables.css` | Insert (grid picker), column resize, merge and split, header row and column, numbered column, cell background (tokens), sort, adding and deleting rows and columns, paste from spreadsheets (TSV or HTML) |
| media | `media/` | `views/media.tsx`, `styles/media.css`, `../../embeds.ts` | Image and file upload by paste, drag-drop or picker, with progress; image resize, align, caption and lightbox; files; embeds (allow-list, paste a URL); link cards (paste a URL, then pick the card) |

Shared files, which no single feature owns and which change only with care for all of them:

- `../nodes.ts`, `../marks.ts`, `../extensions.ts`, `../DocEditorImpl.tsx`, `../api.ts`, `../blockId.ts`,
  `../suggest/`.
- `../../ui/*`, `../../types.ts`, `../../dom.ts`, `../../static/*`, `../../views/kit.tsx`, `../../views/registry.tsx`.
- `styles/doc.css`, `styles/editor.css`, `styles/ui.css`.
- `commands.ts`, `index.ts`, `types.ts`.

## Rules

Commands:

- Features talk through the Tiptap commands listed in `commands.ts`.
- The owner implements its commands in an `Extension` (`addCommands`), typed with `declare module "@tiptap/core"`.
- Callers use `runCommand(editor, "osInsertPanel", "info")`.
- Never import the files of another feature.

Suggestions, popovers and menus:

- Suggestions (`/`, `@`, `[[`, `:` and the rest) use `../suggest`: `suggestExtension` and the one `SuggestOverlay`.
- The people behind `@` come from the host through `DocServices`.
- Popovers and menus use `../../ui/Popover` and `../../ui/MenuList`.
  Their styles are in `styles/ui.css`: `os-pop`, `os-menu*`, `os-ib`, `os-tb`, `os-field`, `os-swatch*`, `os-tip`.
- The chrome CSS of a feature goes in `<feature>/<feature>.css`, imported by its `index.tsx`.
- Content CSS that DocStatic also needs goes in the `styles/*.css` file the feature owns.

Static parity:

- Node views render the same DOM in DocStatic and in the editor (`views/*`, `ViewKit`).
- Editing chrome inside a node view renders only when `useKit().editable`.
  It must not change the size of the node's box, unless it is absolutely positioned or a popover.
- Editing behaviour comes from the `edit` of the live kit (`../viewEdit.tsx`), never from code in `views/*`.
  Static paint then ships none of it.
- `static/parity.test.tsx` must stay green.

Keyboard:

- Every control is reachable by keyboard, has an accessible name, and shows its shortcut in its tooltip
  (`../../ui/keys.ts`).
- Esc closes only the innermost open thing.
  A Popover claims Esc only while it is open.
- `Mod-K` makes a link only with a selection or inside a link.
  Otherwise the event goes through to the shell, which opens its palette, so do not call `preventDefault`.
- Inline code is `Mod-Shift-M`.
- The app owns these shortcuts, so never bind them: `Mod-E`, `Mod-Shift-E`, `Mod-,`, `Mod-1..9`, `Mod-T/W/L/S/\`,
  `Ctrl-Alt-1..9`, `Mod-Shift-C`.

Read-only and hidden pages:

- Read-only (`ctx.readOnly()`) means no editing chrome, no input rules, and no menus that change content.
  Find, copy link to block, the shortcut sheet and selection for comments still work.
- With `visible=false`, overlays are unmounted.
  Extensions must not run timers or network while the page is hidden.

Look:

- Design tokens only.
  The one place for raw colours is the content palette in `doc.css`.
- No coloured borders, left rails, outlines or tinted callout boxes.
  State is a small glyph or dot plus the text colour of the status word.
  Separators are neutral hairlines and whitespace.
- Nothing animates while idle.
  Short `--dur-*` transitions run on direct interaction only, and none under reduced motion.

Performance and tests:

- Heavy code (emoji data, highlight.js languages, KaTeX, mermaid) loads on first use with `import()`.
- `node src/modules/docs/editor/dev/size.mjs` must stay green; the editor chunk is at most 300 KB gz.
- Tests are vitest files next to the code (`*.test.ts(x)`, jsdom).
  Cover the input rules, commands, paste and keyboard behaviour you add.
  Do not test what TypeScript proves.
