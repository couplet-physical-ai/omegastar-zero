<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->
# yjs-surrogate: real Yjs fixtures for the yrs surrogate-split differential

`gen.mjs` writes `server/src/lib/docmodel/tests/yjs_surrogate/case_*.json`. Each file records what real Yjs 13.6.33 does when
text is split inside a UTF-16 surrogate pair. `tests/yrs_yjs_equal.test.ts` replays the same updates through docmodel's Yjs reading and
checks it ends up exactly where Yjs does. `split-fixtures.json` in the same directory is docs-qa's file
(`docs/qa` commit `fb500bdb`, `tools/docs-qa/surrogate/split-fixtures.json`), copied verbatim.

## Regenerate

The generator installs nothing into the repo. It loads yjs and lib0 with `require`, so `NODE_PATH` decides where
they come from:

```sh
mkdir -p /tmp/yjs-gen && cp server/src/lib/docmodel/tests/yjs_surrogate/package.json server/src/lib/docmodel/tests/yjs_surrogate/package-lock.json /tmp/yjs-gen/
(cd /tmp/yjs-gen && npm ci --no-audit --no-fund)
NODE_PATH=/tmp/yjs-gen/node_modules node server/src/lib/docmodel/tests/yjs_surrogate/gen.mjs
(cd server/src/lib/docmodel/tests/yjs_surrogate && sha256sum case_*.json split-fixtures.json > SHA256SUMS)
```

`package-lock.json` pins yjs 13.6.33 and lib0 0.2.120 with their registry integrity hashes.
`SHA256SUMS` lists every fixture: `sha256sum -c SHA256SUMS` in this directory shows an edited one.

- It refuses to run unless the resolved yjs is 13.6.33.
- lib0 is pinned to the version the web client ships, because the Docs editor's diff (`simpleDiff`) comes from it.
- Seeds and clientIDs are fixed, so a second run rewrites byte-identical files.
- It only replaces `case_*.json`.

## What a fixture holds

- `updates`: every v1 update the JS docs exchanged, in order (`hex`, `from`; `sync: true` marks a state-vector
  sync message).
- `docs[]`, one per JS doc:
  - `applied`: the update indices that rebuild the doc, in the order it saw them. Its own local updates are
    included.
  - `roots`: per root, `text` (plus `delta` for a Y.Text, `json` for a Y.Map).
  - `sv` (`Y.encodeStateVector`) and `state` (`Y.encodeStateAsUpdate`).
  - `checkpoints`: text and state vector part-way through the run.
  - `diffs`: `Y.encodeStateAsUpdate(doc, sv)` for each interesting `sv`, including clocks inside a pair. A
    `diff_update` field is present only when `Y.diffUpdate(state, sv)` encodes differently.
- `merges`: `Y.mergeUpdates` of the given inputs:
  - all updates, in order and reversed;
  - each author's runs of consecutive updates;
  - a doc's state together with an early update whose items that state holds split;
  - a doc's state together with diffs taken from inside a pair.

  Inputs are references to the entries above: `u:N` is an update, `state:N` a doc's state and `diff:N:M` one of
  its diffs. A result equal to a doc's state is stored as `state:N`.
- `expect`: a substring that a root must contain in every doc (used by the docs-qa raw split).

## Cases

- **Every docs-qa row** (`cases.mjs`, 21 cases). Each row is run through both client diffs: Canvas
  `spliceText`'s, which can cut pairs, and the Docs editor's `simpleDiff`. Peers and the seed see the edits
  live, and one more doc gets both edits concurrently.
- **docs-qa `rawsplit.mjs`**, rebuilt with raw ops on a Docs page (XmlFragment > paragraph > XmlText).
- **Scripted cases:** a split by remote integrate; a concurrent insert inside a pair; delete ranges that start
  and end inside pairs; formats and embeds next to and inside pairs; and deleted plus GC'd content next to pairs
  (including a GC'd nested Y.Text).
- **Two seeded random runs**, each over 3 clients, with random delivery order and state-vector syncs:
  - `case_random_text`: 2,400 inserts and deletes.
  - `case_random_rich`: 2,000 ops, including formats and embeds, over two roots.

  Their strings mix BMP text, astral characters, ZWJ families, flags, skin tones, U+FFFD and lone ZWJ. Offsets
  are random UTF-16 units, and 40% are forced inside a pair.

## Where JS itself differs, and how the fixtures handle it

- **A lone surrogate in a JS doc's own memory.** The Canvas diff can insert a lone surrogate. That doc's string
  keeps it, but its encoding (TextEncoder) and every peer get U+FFFD. Such roots carry `raw_utf16`, the exact
  JS code units. The test checks that yrs equals them with each lone surrogate replaced by U+FFFD.
- **A format boundary inside a pair.** `Y.Text.format` splits the pair in that doc even when no format item
  lands there and nothing is sent. Peers keep the pair while the state vectors match. The random run therefore
  widens formats to whole pairs, and the generator asserts that each doc is byte-equal to a fresh JS doc fed the
  same updates.
- **Out-of-order structs.** yrs 0.28 integrates an out-of-order struct whose origins exist and fills the clock
  gap with a Skip, while Yjs keeps it pending. After that, yrs can leave a later struct pending forever, which
  reproduces with plain ASCII. The server already refuses updates that need what the room lacks. So in the
  random runs a receiver takes only updates that apply without anything pending, and checkpoints are taken only
  when nothing is pending.
