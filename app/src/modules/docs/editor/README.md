# Docs editor

The editor is Tiptap 3.31.4 (MIT extensions only) on Yjs (`@tiptap/y-tiptap` 3.3.0), with one Yjs copy.
The schema is `contract/docs/schema/schema.json`.
`impl/extensions.test.ts` fails if the Tiptap schema drifts from it.

## Public API (`index.ts`)

- `<DocEditor>` paints `<DocStatic>` at once and loads the Tiptap chunk (`impl/DocEditorImpl`, lazy).
  It swaps to the live editor when the Y.Doc is `synced` and the editor has painted underneath.
  Static and live DOM are identical (`static/parity.test.tsx`), so the swap causes no layout shift.
- `<DocStatic>` renders ProseMirror JSON statically, with the same DOM and CSS and no Tiptap imports.
  A reader of a live Y.Doc rebuilds only the top-level blocks that changed (`yElementToJSON`) and keeps the other
  objects.
  Unchanged blocks are skipped, keyed by blockId (`static/keyed.test.tsx`).
- Comment highlights on `<DocStatic>` take these props:
  `highlights` (from `inlineHighlights(fragment, threads)` in `highlights.ts`, Yjs only), `activeThread`,
  `onHighlightClick`, and `threads` with `onAnchorsResolved`.
  `onAnchorsResolved` reports placed and orphaned thread ids, as DocEditor reports them.
- `preloadDocEditor()` starts loading the chunk on intent, such as a hover over a page row.
- The types are in `types.ts` (`DocEditorProps`, `DocServices`, `DocEditorApi` and the rest).
  `types.ts` is the full contract.

The editor never opens a socket and never imports app data code.
The page passes it the `Y.Doc`, the `Awareness` and a `DocServices` object, built in `../host`.

The write lock: the editor writes nothing while `readOnly` is true, or while the shared content does not fit this
schema (`onSchemaMismatch`).
Keys, paste, drop, commands and undo are all held back.
The person's undo history is kept and comes back when `readOnly` turns false.
Recovery from a schema mismatch starts a fresh one.

### Light paths

The host imports these directly:

- `static.ts`, for first paint.
  It holds DocStatic only, with no Tiptap, no ProseMirror view code and no Yjs.
- `highlights.ts` (`inlineHighlights`) and `../schema/yjson.ts` (`yFragmentToJSON`, `yElementToJSON`).
  They sit beside the host's provider, for view-level readers that never load `index.ts`.
  `highlights.ts` uses Yjs only and costs at most 2 KB gz of its own.
- `unsent.ts`: `unsentChanges(doc, server)` says what this client holds that the server does not.
  The page asks after a 4409, 4401, 4403 or 4404 close, or while offline, and learns whether there is anything, how
  many blocks, and their plain text.
  Yjs only; at most 2 KB gz of its own.

DocDiff comes from `index.ts`.
Neither `static.ts` nor `index.ts` imports Yjs, and size.mjs forbids it.
`schema/yjson.ts` reads the host's Y types structurally.
Yjs arrives once, with the host's provider.

### Toolbar

Pass `toolbarSlot`, an element in the page chrome.
Without one, DocEditor reserves a sticky row at the top of `.os-doc-host`.
With the reserved row, the scroll container must not have `padding-top`.
Sticky positions count from the padding edge, which would leave a gap above the toolbar.

## Sizes

`node src/modules/docs/editor/dev/size.mjs [--why]` measures the eager graph of each entry.
It counts "all-in": everything but React.
The budgets are 25, 60 and 300 KB gz for the static, entry and editor graphs.
The headroom targets, measured the same way, are 22, 50 and 250.
For information only, it also prints the size without the icon runtime of lucide and without Yjs, which the host's
provider chunk shares.

These are not eager, on purpose:

- DocDiff and the embed parser.
- Embed internals: `views/embed.tsx`, `styles/embed.css`, and the provider labels in `embedLabels.ts`.
- Include bodies, menus and pickers, and the paste kit.
- KaTeX and mermaid.
  The mermaid library loads inside the diagram view.
  Their output styles (`styles/render.css`) load with their chunks.
- Highlight grammars, emoji data, and date tooltips (`views/dateTip.ts`, set on hover).
- Comment-anchor reporting (`anchorReport.ts`).
- Editing behaviour.
  Views take it from the `edit` of the live kit (`impl/viewEdit.tsx`): rich-overlay asks, expand keys, the decision
  toggle, the media viewer, and the image and embed chrome in `impl/features/media/edit.tsx`.
- The open source box of a math or diagram block (`styles/live.css`).
- Print rules, in a `media="print"` stylesheet.

A lazy module imports nothing from the static chunk; helpers are passed in.
Otherwise the bundler splits that chunk.

## Third parties

Opening a page contacts no third party.
Embeds are click-to-load posters.
The iframe is created on click or Enter, sandboxed, with `loading="lazy"`.
Link-card and external image URLs load only through `services.fileUrl({ src })`.
That call must return a URL on this server, the image proxy.
A host that returns the input unchanged gets no image.
`views/embeds.network.test.tsx` checks this with every embed provider (`dev/embedsDoc.ts`, harness `?seed=embeds`).

## Contracts kept by tests

- Schema: `impl/extensions.test.ts` checks that the Tiptap schema equals schema.json.
- Static and live DOM are the same: `static/parity.test.tsx`.
  The server's HTML follows `contract/docs/schema/CANONICAL.md`, with the `golden` and `canonical` tests.
- UI rules: `styles/ui-rules.test.ts` allows no coloured outline, border or ring, and no accent tint.
  Focus rings are exempt.
- Nothing editor code starts outlives its editor.
  `testing/setup.ts` fails a test file that ends with an editor timer, a page or Yjs or awareness listener, or a DOM
  observer still live (`testing/timers.ts`).
  There is no skip list.

### The room

The room is `impl/roomColor.ts` and `impl/multiplayer.ts`, with their tests.

- Up to ten people hold distinct caret colours.
  Each takes the lowest free index of the host's palette and keeps it while present.
  The colour travels in awareness as `user.color` and `colorAt`, and every write of `user` is merged.
- A peer's selection names them on hover.
- `jumpTo`, `follow` and `onFollowChange` follow a peer.
- Awareness `commenting` is drawn as "<name> is commenting" (`setCommenting`).

### Table size

`tableDom.ts` counts table size in slots: TableMap width times rows, as the server check in `server/src/lib/docmodel` counts.

- A table paints at most 100,000 slots.
  Past that it paints the first rows read-only, then "N more rows not shown" and Copy table as CSV.
  The CSV holds every row, is built in chunks and can be cancelled.
  It puts a `'` before anything a spreadsheet could read as a formula.
- A local change may not take a table past 20,000 slots and above its own size.
  Typing, shrinking and moving never count.
  Changes from peers and undo come through Yjs and always apply.
- A page paints at most 300,000 cells or 20,000 rows.
  Rows cost DOM at any width, and a collapsed table counts nothing.
  Tables after that limit paint collapsed behind "Show table".
- None of this ever locks the page.
- No prosemirror-tables map is built for a table past the floor, or past the page's map budget of 1,000,000 slots.
  `limits.ts` wraps TableMap.get, and `mapPin.test.ts` pins that wrapper to the library's build.
  Such a table gets a read-only partial paint and a sentence saying so.
- Tests: `static/tableCells`, `impl/bigTable`, `tableCsv`, and in `impl/features/tables/`: `cap`, `slots`, `noMap`,
  `noMap.many`, `noMap.off`, `mapPin`, `pageRows`.
  `noMap.off` checks that each no-map row fails with the wrapper taken off.

### Mentions

Mentions follow API.md §8.

- The id is a lower-case person uuid, or absent.
- No node the editor builds keeps an address.
  `mention.email` is stripOnWrite for the picker, the API, paste, insert and peers alike.
  Without an id, the label stands alone.
- A chip names the person the id resolves to (`searchPeople(id)`), never the stored label.
  The label shows while the lookup is pending (aria-busy).
  It shows grey, with a reason, when the id does not resolve, the person is not active, or there is no id
  (`mentionText.ts`).
- Copy takes the shown name.
- An id with other casing, left in Yjs, reads lower-case and is never written back.
- Tests: `inline/mentionId`, `views/mentionName`.
- In the app, `searchPeople` and the recent people come from `../host/people.ts`, over `ui/peopleSearch.ts`.

### What this computer keeps

What this computer keeps is per person, keyed by the signed-in id.
The sign-out wipe in `../data/signOut.ts` matches the same prefixes.

- Reserved heights: `omz.docs.reserve.v2.<person>`, for DocStatic's `person` and the editor's user.
- Recent people, pages and emoji: `omz.docs.recent.v2.<person>.<kind>`.
- Nothing is read or kept before a person is named.
- The old shared keys are removed on first load.
- Test: `views/reserve`.

## Comment anchors

An anchor is `InlineAnchor` in `types.ts`, stored as-is in `comments.anchor`.
`anchors.ts` finds it, and the editor, `inlineHighlights` and `onAnchorsResolved` share that one resolver:

1. First the relative positions, skipped when null or when their text was deleted.
   With a `blockId`, they count when they start in that block's textblock and cover a non-empty range.
   Edits inside the quote then keep the comment.
   Without a `blockId`, they count only when the covered text equals the quote.
   Whitespace is squashed for that, and a quote at the length cap matches as a prefix.
2. Else the textblock with that `blockId`: the occurrence of the quote nearest `offset`, or the first one when there
   is no offset.
3. Else a unique occurrence of the quote inside one textblock anywhere.
   With none or several, the comment is orphaned.

Only step 1 finds a quote across blocks.
Texts and the block index are cached per fragment, and a Yjs `beforeObserverCalls` listener drops the entry of each
changed block.
Resolving again is cheap even on pages of 5,000 blocks.

## Known limitations

### Moving a block someone is typing in

Yjs has no move.
y-prosemirror turns a type change (paragraph to heading, list or panel) into a delete and an insert.
It turns a move within one type into a text diff of the siblings.
So the typist's inserts land in a deleted element, or in the block that took its place.

The typist's client puts back what a concurrent move, Turn into or rewrite displaced (`impl/features/recover/`).
It does so only where Yjs proves the peer never saw the text.
The proof comes from origin and rightOrigin references and the clock of each client.

Anything it cannot prove goes to a notice, and so does typing whose block is gone.
The notice names the block, offers Copy and Dismiss, and stays until dismissed.
It is kept on this computer per person and page across reloads (`recover/kept.ts`), and it shows in that person's
other tabs, never to another person.
In private mode or with a full quota it cannot be kept, and it says so.

A character is never put in the page twice, and never lost from both.
The caret stays in its block (`impl/caretKeep.ts`).

### Caret drift in y-tiptap

In y-tiptap 3.3.0, `restoreRelativeSelection` treats any text change in the caret's block as misresolved
(`isMisresolvedAfterStructuralChange`).
It then keeps the old offset, so a peer typing before your caret made the caret drift.

`impl/caretKeep.ts` works around it.
It reads y-sync's own relative positions in the Y children of that block, which costs O(block).
Then it diffs the text of the block.
A caret keeps to the character before it, so a peer's text typed exactly at the caret goes after it.
A range keeps exactly its characters.
The y-sync change also drops stored marks.
caretKeep restores them while the caret keeps its character, except while composing.

## Layout

| Path | What |
|---|---|
| `DocEditor.tsx`, `DocStatic.tsx`, `index.ts`, `types.ts` | The public surface, on the main bundle side, with no Tiptap |
| `dom.ts`, `tableDom.ts`, `a11y.ts`, `embeds.ts` | DOM specs that static and live rendering share |
| `views/` | One React view per rich node, used by both renderers (`ViewKit` switches wrapper and content) |
| `static/render.tsx` | JSON to React with ProseMirror's own DOM, textblock hack nodes included |
| `impl/` | The lazy chunk: Tiptap extensions, node views, the blockId plugin, the API |
| `styles/doc.css` | Content styles, static and live; `styles/editor.css` holds live-only chrome |
| `dev/` | The dev-only harness and test server, never imported by app code |

## Dev harness: two windows, one doc

```sh
cd app
timeout 7200 node src/modules/docs/editor/dev/server.mjs 5379 &          # y-websocket rooms and /upload, 127.0.0.1 only
timeout 7200 bunx vite --config src/modules/docs/editor/dev/vite.config.ts # http://127.0.0.1:5372/modules/docs/editor/dev/index.html
```

Open `?room=demo&seed=1` in two windows.
`seed=1` seeds the every-node fixture into an empty room.

Query params:

- `room`, `seed`, `name=`, `server=host:port`.
- `big=<KB>` or `blocks=<n>` seeds a large doc.
- `theme=light`, `width=wide|full`.
- `ro=1` opens read-only, and `strict=1` renders under React StrictMode.

The ports come from `HARNESS_PORT` and `HARNESS_WS_PORT`, by default 5372 and 5379.
For browser QA on a production build, run `bunx vite build --config src/modules/docs/editor/dev/vite.config.ts`.
It writes to `/tmp/os-docs-editor-harness`; `HARNESS_OUT` overrides that.
Then run `vite preview` with the same config.

The dev server also answers the counted acks of API.md §9 (message type 102).
Without them the page never shows Saved.

A QA gotcha: a headless browser driver may send keyCode 46 (Delete) for the key ".".
In a contenteditable, ProseMirror then deletes forward instead of typing a period.
Type punctuation with `document.execCommand("insertText")` instead.
