# Add a block type to Docs

A new block type for Docs pages, such as a panel, a diagram or a table of contents, touches 30 to 40 files.
The schema is the contract, and the editor, the static reader and the server's document model each follow it.
This page lists the files in the order to change them.
Ship them in one commit; a schema change without its editor and server half breaks a test on the other side.

A change that only adds editing behaviour (keys, a menu, a paste rule) for blocks that exist already is much smaller.
It is one folder under `app/src/modules/docs/editor/impl/features/` and one line in its `index.ts`.
The [features README](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/app/src/modules/docs/editor/impl/features/README.md)
has the rules.

Below, `D/` is `app/src/modules/docs/` and `M/` is `server/src/lib/docmodel/`.
Use an existing block of the same kind as the model:

- `diagram` or `mathBlock` for a block that holds plain text.
- `toc` or `childPages` for a block with no content.
- `panel` or `expand` for a block that holds other blocks.

Grep its name across `contract/`, `app/src/modules/docs/` and `server/src/lib/docmodel/`, and add yours beside it.

## 1. The contract

1. `contract/docs/schema/schema.json`: the node, with its attrs, defaults, content expression and group.
   The order of `nodes` matters; read the Format section of `D/schema/README.md`.
   Give it a `blockId` if a comment, a link or a diff should find it.
2. `contract/docs/schema/attr-cases.json`: a row for every attr that reaches a style, a class, a tag or a React child.
3. `contract/docs/schema/fixtures/every-node.json`: one instance of the node.
   `D/schema/schema.test.ts` fails until the fixture uses every node.

## 2. The app's schema code

4. `D/schema/types.ts`: the node's name in `NODE_NAMES` and its attrs in `NodeAttrsMap`, written by hand.
5. `D/schema/attr-specs.json`, generated:
   `UPDATE_ATTR_SPECS=1 npx vitest run src/modules/docs/schema/check.test.ts` (from `app/`).

## 3. The editor

6. `D/editor/impl/nodes.ts`: the Tiptap node, built from the schema entry.
7. `D/editor/impl/blockNames.ts`: the name people see ("Diagram").
8. `D/editor/textblocks.ts`, only if the block holds text.
   Comment anchors, other people's carets for view-level readers, and the static reader read this set.
9. `D/editor/views/blocks.tsx`: the view, the same DOM in the static reader and the live editor.
   Editing chrome renders only when `useKit().editable` and never changes the size of the block.
10. `D/editor/views/registry.tsx`: one line in `VIEWS` (`text: true` for a block that holds plain text).
11. `D/editor/impl/nodeViews.tsx`, only if the block's text is edited in place (`TEXT_EDITING`).
12. The owning feature, usually `D/editor/impl/features/rich/`:
    an insert command in `commands.ts` (`osInsert<Name>`), keys in `keys.ts`, and an editing bar in `Overlay.tsx`.
    List the command in `D/editor/impl/features/commands.ts`.
13. `D/editor/impl/features/slash/catalog.ts`: the slash menu entry, with aliases and keywords.
14. `D/editor/impl/features/format/toolbar/specs.tsx`: the toolbar's insert menu, if it belongs there.
    `D/editor/impl/features/format/state.ts` if text styles do not apply inside it.
15. `D/editor/impl/paste/markdown.ts`, if a markdown construct should paste as this block.
16. `D/editor/diff/diff.ts`: `WORD_DIFF`, if the history view should compare its text word by word.
17. `D/editor/static/hostile.ts`: the node with hostile attr values, for the static reader's sanitizer test.
18. Content CSS in the `D/editor/styles/*.css` file the feature owns (`blocks.css` for rich blocks).
    Editor-only chrome goes in the feature's own CSS file.

## 4. The server's document model

19. HTML out: `M/html/write/blocks.ts`, plus `views.ts` for attrs the view does not show.
    The server's HTML must equal the static reader's canonical form, so `contract/docs/schema/CANONICAL.md` is the rule.
20. HTML in: `M/html/read/own.ts` and `M/html/read/views.ts`, so a page exported and read back is the same page.
21. Markdown out and in: `M/markdown/write/mod.ts` (or `atoms.ts`, `code.ts`) and `M/markdown/read/blocks.ts`.
22. The test generators that build random documents: `M/tests/docgen/mod.ts`, `M/tests/yjs_review/generate.ts`,
    `M/tests/storable/gen.ts`, and `M/tests/rebase/inventory.ts` if the block holds text.

## 5. Regenerate and check

23. The static goldens, from `app/`:
    `UPDATE_GOLDEN=1 npx vitest run src/modules/docs/editor/static/golden.test.tsx`,
    then the same for `canonical.test.tsx` and `fixtures.test.tsx` in that folder.
    This rewrites `every-node.static.html`, `every-node.canonical.html` and `every-node.json.sha256`.
    Read the diff: it should add your block and change nothing else.
24. Run the tests that hold the parts together, one file at a time:
    - `D/schema/schema.test.ts` and `D/schema/check.test.ts`: names, defaults and the sanitizer.
    - `D/editor/impl/extensions.test.ts`: the Tiptap schema matches `schema.json`.
    - `D/editor/static/parity.test.tsx`: the static and live DOM are the same.
    - `D/editor/impl/paste/ownclip.test.tsx`: copy and paste keep every node.
    - From `app/`, `node src/modules/docs/editor/dev/size.mjs`: the editor's bundles stay within their gzip budgets.
    - On the server, `M/tests/html.test.ts`, `M/tests/markdown.test.ts` and `M/tests/model.test.ts`.
25. Run the gate in `AGENTS.md`.
