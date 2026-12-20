<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->
# docmodel ⇄ y-tiptap interop

`interop.mjs` runs the editor's real Yjs binding (`yjs` 13.6.33, `@tiptap/y-tiptap` 3.3.0) over a ProseMirror schema built from `contract/docs/schema/schema.json` exactly like `pm.ts` (attr validators included).

- `fixtures/*.js.json`: updates produced by y-tiptap (the every-node fixture, then an incremental edit made by y-tiptap's own `updateYFragment`) plus the JSON y-tiptap reads back and inline-comment anchors (`Y.relativePositionToJSON` pairs).
  `tests/interop.test.ts` reads them with `readY` on every run.
- `cd server && bun test ./src/lib/docmodel/tests/interop.test.ts` also writes docmodel-made updates (the fixture written from scratch, and the JS doc edited by `applyOps` + `writeY`), copies this directory to `DOCMODEL_INTEROP_TMPDIR` (default `<os tmpdir>/docmodel-interop`), runs `npm ci --no-audit --no-fund` there and `node interop.mjs check`: y-tiptap must build the doc without deleting any element, `node.check()` must pass, the JSON must equal docmodel's, and every anchor must still cover its text.
  Without Node/npm (or offline) that half is skipped; set `DOCMODEL_INTEROP_REQUIRED=1` to make it fail instead.
- node_modules never lives in the source tree.

Regenerate the JS fixtures (only when the schema or y-tiptap changes):

```sh
d=$(mktemp -d) && cp package.json package-lock.json interop.mjs "$d" && (cd "$d" && npm ci --no-audit --no-fund) \
  && DOCMODEL_SCHEMA_DIR=$PWD/../../../../../../contract/docs/schema node "$d/interop.mjs" gen "$PWD/fixtures"
```
