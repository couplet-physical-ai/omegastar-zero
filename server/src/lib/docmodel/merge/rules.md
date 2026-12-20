<!-- nollm-ignore-file: verbatim Folio port, core 1aa006b -->
Write-back of a page an agent read in a lossy format (markdown, HTML): blocks the agent did not touch are kept exactly as stored, so `write_y` leaves their Yjs items, comment anchors and concurrent edits alone; in a block the agent edited, what it left as the format showed it stays as stored too (its type, attrs, the text around the edit).

`current` is the stored page, `canon` the page read back through the format, `new` the agent's text read as a tree with its block ids as written (duplicates included).
A current node's canon is the canon node at its place while the round trip keeps each parent's child count; below a parent whose count it changed, the canon child carrying its block id.

- **Pairing.** A new node continues the current block whose id it carries, anywhere in the page (moves keep their identity), if the format writes that id.
  A current node whose id the format does not write (pipe-table cell paragraphs in markdown) or that has none (rows, cells, columns) is continued by the new node of its kind at the same position, when the parents are paired, of one kind, and have as many children in current, canon and new.
  Nothing else pairs: a block whose comment the agent removed is a new block.
- **Untouched.** A paired node equal to its current node's canon (block ids ignored) is replaced by the current subtree, exactly.
- **Edited.** Any other paired node is built from `new` and then keeps, where the agent left the canon as it was: the stored type when `new` has the canon's type (a lossy read retyped it, e.g. a list read as a task list), each stored attr whose `new` value equals the canon's, and, in a textblock whose canon holds the stored text and atoms in order (a format may only move marks and change atom attrs there), the stored inline nodes outside the one window where `new` differs from the canon; the window takes `new`'s nodes.
  Otherwise `new`'s version.
- **Reshaped.** When the format reads a paired node's children back in another number (lists deeper than its reader goes are flattened, wrappers it cannot write), they pair by block id only.
  If `new` keeps the canon's shape there (same types, ids and child counts) and changes only attrs and inline content of nodes with ids, the stored subtree is kept with those changes applied by the Edited rule; otherwise the subtree is built from `new`.
- **One holder per id.** Claims are granted outermost first.
  For one current node, the claim most in place wins (same parent, then how many of its two neighbours continue the current node's neighbours; an only child that stays one is in place), then an untouched one beats an edited one, then the first in document order.
  A granted untouched subtree holds every id inside it; an edited grant takes its node's id; every other new node loses any id the current page holds and gets a fresh one.
  So a pasted or duplicated block never takes an existing block's identity, an id the format does not write can only be kept in place, and no id moves to a different block.
- **Ids alone.** A write whose page equals the stored page as its format shows it (the canon: a lone `hardBreak` paragraph and an empty one are both `&nbsp;` in markdown), ignoring block ids, is a no-op: nothing is written, every stored id stays on its own block (in every format; moving ids between blocks the format shows alike, or dropping one block's marker and writing another's on a block that reads the same, changes nothing).
- **Limits.** Kept current blocks are copied as stored; every other top-level block goes through `repair`, then new blocks get random ids (unique on the page, never an id the stored page holds; an id once deleted never comes back on another block) and the page is cut to `MAX_NODES` like `from_markdown`, so `validate` accepts it.
- **Deletes.** A block whose id marker the agent drops is deleted, with what is anchored on it (comments, mentions);
  `write_y_checked` names every deleted block id in `Written.deleted`.

Elements the page holds but `read_y` cannot represent (unreadable blocks, unknown elements) are not in `current`;
`write_y` never deletes them and never writes an id one of them holds.

Without a base the merge is two-way: what the agent wrote differently from the current page takes the new version, even when the difference is a human edit made after the agent read the page (by design for `overwrite: true`).
The Edited rule compares with the canon of the current page, not of the page the agent read.

Cost: one index of the current page (a `HashMap` by id), two passes over the new tree: O(n × depth) for n block-level nodes (depth ≤ `MAX_DEPTH`, so linear in practice), plus the format round trip of the current page.
For markdown the round trip is per top-level block, and a block whose source the agent left byte for byte (with its id) is its own canon: only changed blocks are read back.
An edited textblock costs one pass over its text.
