# Docs editor

Owner: `docs-editor`. Tiptap 3.31.4 (MIT extensions only) on Yjs (`@tiptap/y-tiptap` 3.3.0), one Yjs copy.
The schema is `../schema/schema.json`; `impl/extensions.test.ts` fails if the Tiptap schema drifts from it.

## Public API (`index.ts`)

- `<DocEditor>`: paints `<DocStatic>` at once, loads the Tiptap chunk (`impl/DocEditorImpl`, lazy), and swaps to
  the live editor when the Y.Doc is `synced` and the editor has painted underneath. Static and live DOM are
  identical (`static/parity.test.tsx`), so the swap causes no layout shift.
- `<DocStatic>`: static render of ProseMirror JSON with the same DOM and CSS; no Tiptap imports. For a reader of
  a live Y.Doc: rebuild only changed top-level blocks (`yElementToJSON`) and keep the other objects; those blocks
  are skipped, keyed by blockId (`static/keyed.test.tsx`). Comment highlights: `highlights` (from
  `inlineHighlights(fragment, threads)` from `highlights.ts`, Yjs only), `activeThread`, `onHighlightClick`, and
  `threads` + `onAnchorsResolved` (placed / orphaned thread ids, as DocEditor reports them).
- `preloadDocEditor()`: start loading the chunk on intent (hover over a page row).
- Types: `types.ts` (`DocEditorProps`, `DocServices`, `DocEditorApi`, ...). The full contract is `types.ts`.

The editor never opens a socket and never imports app data code: docs-app passes the `Y.Doc`, the `Awareness`
and a `DocServices` object.

Write lock: the editor writes nothing while `readOnly` is true or the shared content does not fit this schema
(`onSchemaMismatch`), whatever the path (keys, paste, drop, commands, undo); the person's undo history is held and
comes back when `readOnly` turns false. A schema-mismatch recovery starts with fresh undo history.

Light paths the host imports directly: `static.ts` (DocStatic only: no Tiptap, ProseMirror view code or Yjs) for
first paint; `highlights.ts` (`inlineHighlights`: Yjs only, ≤2 KB gz of its own) and `../schema/yjson.ts`
(`yFragmentToJSON`, `yElementToJSON`) beside the host's provider, for view-level readers that never load
`index.ts`; `unsent.ts` (`unsentChanges(doc, server)`: Yjs only, ≤2 KB gz of its own) for what this client holds
that the server does not (after a 4409/4401/4403/4404 close or offline): whether, how many blocks, their plain text.
DocDiff comes from `index.ts`. Neither `static.ts` nor `index.ts` imports Yjs (`schema/yjson.ts` reads
the host's Y types structurally; size.mjs forbids it): Yjs arrives once, with the host's provider. Toolbar: pass `toolbarSlot` (an element in the page chrome) or let DocEditor reserve a sticky row
at the top of `.os-doc-host`; with the reserved row, the scroll container must not have `padding-top` (sticky
offsets from the padding edge, leaving a gap above the toolbar).

Sizes: `node src/modules/docs/editor/dev/size.mjs [--why]` gates each entry's eager graph "all-in" (everything but React)
against the contract budgets 25/60/300 KB gz; headroom targets on that same method are 22/50/250. It also prints,
for information only, the size without lucide's icon runtime and Yjs (shared with docs-app's provider chunk). Every
feature commit states its all-in cost. Not eager on purpose: DocDiff, the embed parser, embed internals
(`views/embed.tsx`, `styles/embed.css`, provider labels in `embedLabels.ts`), include bodies, menus and pickers, the
paste kit, KaTeX, mermaid (the library loads inside the diagram view), highlight grammars, emoji data, date tooltips
(`views/dateTip.ts`, set on hover), comment-anchor reporting (`anchorReport.ts`), KaTeX and mermaid output styles (`styles/render.css`, with their chunks),
editing behaviour (views take it from the live kit's `edit`, `impl/viewEdit.tsx`: rich-overlay asks, expand keys,
decision toggle, media viewer, image and embed chrome in `impl/features/media/edit.tsx`), the open source box of a
math or diagram block (`styles/live.css`), print rules (a `media="print"` stylesheet). A lazy module imports nothing from the static chunk (helpers are passed in), or the
bundler splits that chunk.

Third parties: opening a page contacts none. Embeds are click-to-load posters (the iframe is created on click or
Enter, sandboxed, `loading="lazy"`); link-card and external image URLs load only through `services.fileUrl({ src })`,
which must return a URL on this server (the proxy); a host that returns the input unchanged gets no image.
`views/embeds.network.test.tsx` checks it with every embed provider (`dev/embedsDoc.ts`, harness `?seed=embeds`).

## Contracts kept by tests

- Schema: `impl/extensions.test.ts` (Tiptap schema = schema.json).
- Static = live DOM: `static/parity.test.tsx`; server HTML: `static/CANONICAL.md` (+ `golden`/`canonical` tests).
- UI rules: `styles/ui-rules.test.ts` (no coloured outline/border/ring, no accent tint; focus rings exempt).
- The room (`impl/roomColor.ts`, `impl/multiplayer.ts`): up to ten people hold distinct caret colours (docs-app's
  palette, lowest free index, kept while present; awareness `user.color`/`colorAt`, every `user` write merged);
  a peer's selection names them on hover; `jumpTo`/`follow`/`onFollowChange`; awareness `commenting` drawn as
  "<name> is commenting" (`setCommenting`). `impl/roomColor`, `impl/multiplayer` tests; `dev/ten.mjs` times it.
- Nothing editor code starts outlives its editor: `testing/setup.ts` fails a test file that ends with an editor timer,
  page or Yjs/awareness listener, or DOM observer still live (`testing/timers.ts`; no skip list).
- Table size (`tableDom.ts`), in slots (TableMap width x rows, as docs-model's server check counts): a table paints
  at most 100,000 (the first rows, read-only, then "N more rows not shown" and Copy table as CSV of every row,
  chunked and cancellable, a ' before anything a spreadsheet could read as a formula); a local change may not take
  a table past 20,000 and above its own size (typing, shrinking, moving never count; peers and undo are Yjs and
  always apply); past 300,000 cells or 20,000 rows painted on a page (rows cost DOM at any width; a collapsed table
  counts nothing), later tables paint collapsed behind "Show table". Never the page lock.
  No prosemirror-tables map is built for a table past the floor or past the page's 1,000,000-slot map budget
  (limits.ts wraps TableMap.get, pinned to the library's build by `mapPin.test.ts`): read-only partial paint, a
  sentence. `static/tableCells`, `impl/bigTable`, `impl/features/tables/{cap,slots,noMap,noMap.many,noMap.off,
  mapPin,pageRows}`, `tableCsv` tests (noMap.off: each no-map row fails with the wrapper taken off).
- Mentions (API.md §8): the id is a lower-case person uuid or absent; no node the editor builds keeps an address
  (`mention.email` is stripOnWrite: picker, API, paste, insert and peers alike; without an id, the label alone). A chip names the person the id resolves to (`searchPeople(id)`), never the stored label; the
  label shows while pending (aria-busy), or grey with a reason when the id does not resolve, the person is not
  active or there is no id (`mentionText.ts`, pinned by docs-app's test). Copy takes the shown name.
  Another casing left in Yjs reads lower-case and is never written back. `inline/mentionId`, `views/mentionName`.
- What this computer keeps is per person, keyed by the signed-in id (docs-app's sign-out wipe matches the prefixes):
  reserved heights `omz.docs.reserve.v2.<person>` (DocStatic's `person`, the editor's user), recent people,
  pages and emoji `omz.docs.recent.v2.<person>.<kind>`; nothing is read or kept before a person is named,
  and the old shared keys are removed on first load. `views/reserve` test.

## Comment anchors

An anchor (`types.ts` `InlineAnchor`, stored as-is in `comments.anchor`) is found by `anchors.ts`, the one resolver
the editor, `inlineHighlights` and `onAnchorsResolved` share:

1. The relative positions (skipped when null, or when their text was deleted). With a `blockId`: accepted when they
   start in that blockId's textblock and cover a non-empty range, so edits inside the quote keep the comment. Without
   one: only when the covered text equals the quote (whitespace squashed; a quote at the cap matches as a prefix).
2. Else the textblock with that `blockId`: the occurrence of the quote nearest `offset` (no offset: the first).
3. Else a unique occurrence of the quote inside one textblock anywhere; none or several: orphaned.

A quote across blocks is found by step 1 only. Texts and the block index are cached per fragment (invalidated per
changed block by a Yjs `beforeObserverCalls` listener), so repeated resolving is cheap on 5,000-block pages.

## Known limitations

- Concurrent Move / Turn into while someone types in that block. Yjs has no move: y-prosemirror turns a type change
  (paragraph to heading, list, panel) into delete + insert and a same-type move into a text diff of the siblings, so
  the typist's inserts land in a deleted element or in the block that took its place. The typist's client puts
  back what a concurrent move, Turn into or rewrite displaced (`impl/features/recover/`), but only where Yjs proves
  the peer never saw it (origin/rightOrigin references, per-client clocks); anything it cannot prove, and typing
  whose block is gone, goes to a notice that names the block, with Copy and Dismiss, and stays until dismissed: kept on this computer per
  (person, page) across reloads and shown in that person's other tabs (`recover/kept.ts`), never to another person;
  where it cannot be kept (private mode, full quota) it says so. A
  character is never put in the page twice; never in neither. The caret stays in its block (`impl/caretKeep.ts`).
- y-tiptap 3.3.0 `restoreRelativeSelection` treats any text change in the caret's block as misresolved
  (`isMisresolvedAfterStructuralChange`) and keeps the old offset, so a peer typing before your caret made it drift.
  Worked around in `impl/caretKeep.ts`: y-sync's own relative positions read in that block's Y children (O(block)),
  then a text diff of the block. A caret keeps to the character before it, so a peer's text typed exactly at it goes
  after it; a range keeps exactly its characters. y-sync's change also drops stored marks; caretKeep restores them
  while the caret keeps its character, except while composing.

## Layout

| Path | What |
|---|---|
| `DocEditor.tsx`, `DocStatic.tsx`, `index.ts`, `types.ts` | Public surface (main bundle side: no Tiptap) |
| `dom.ts`, `tableDom.ts`, `a11y.ts`, `embeds.ts` | DOM specs shared by static and live rendering |
| `views/` | One React view per rich node, used by both renderers (`ViewKit` switches wrapper/content) |
| `static/render.tsx` | JSON → React with ProseMirror's own DOM (textblock hack nodes included) |
| `impl/` | The lazy chunk: Tiptap extensions, node views, blockId plugin, API |
| `styles/doc.css` | Content styles (static + live); `styles/editor.css` live-only chrome |
| `dev/` | Dev-only harness and test server (never imported by app code) |

## Dev harness (two windows, one doc)

```sh
cd app
timeout 7200 node src/modules/docs/editor/dev/server.mjs 5379 &          # y-websocket rooms + /upload, 127.0.0.1 only
timeout 7200 npx vite --config src/modules/docs/editor/dev/vite.config.ts # http://127.0.0.1:5372/src/modules/docs/editor/dev/index.html
```

Open `?room=demo&seed=1` (seeds the every-node fixture into an empty room) in two windows. Query params:
`room`, `seed`, `big=<KB>` (seed a large doc), `theme=light`, `width=wide|full`, `ro=1`, `strict=1`, `name=`,
`server=host:port`. Production build for browser QA: `npx vite build --config src/modules/docs/editor/dev/vite.config.ts`
(outputs to `/tmp/os-docs-editor-harness`, override with `HARNESS_OUT`), then `vite preview` with the same config.

QA gotcha: headless Copper's `browser_press_key "."` sends keyCode 46 (Delete) into contenteditable, so
ProseMirror deletes forward instead of typing a period. Type punctuation with `document.execCommand("insertText")`
through `browser_evaluate`.
