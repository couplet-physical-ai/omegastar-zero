# yrs 0.28.0, patched

This directory is yrs 0.28.0 exactly as published on crates.io (`cargo` registry source, checksum in the
crates.io index), with one change, wired in through `[patch.crates-io]` in the root `Cargo.toml`.

## The change (`src/block.rs`, `src/block_store.rs`, `src/store.rs`)

yrs 0.28 splits a string item inside a UTF-16 surrogate pair by keeping the whole pair on the left
(the Yjs rule is a commented-out TODO in `ItemContent::splice`). The item's length then disagrees with
its content, and every update yrs encodes from it lists one clock too few: a stored row that does not
read back as what clients show.

Yjs (JS) replaces each half of a split pair with U+FFFD (`ContentString.splice`). The patch does the
same in `split_owned`, used by `ItemContent::splice` (every split: remote integrate, block split, local
edits) and `ItemContent::encode_slice` (diffs that start or end inside an item).

The two U+FFFD are 6 UTF-8 bytes where the pair was 4. A document counting text in bytes (yrs's default,
`OffsetKind::Bytes`) caches each text's length in its parent, so `ItemPtr::splice_live` (the split of an
integrated item, from `BlockStore::split_block` and `Store::materialize`) adds that growth to a live,
counted item's parent; `BlockStore` carries the document's offset kind for it. UTF-16 counts are
unchanged by the split, as in Yjs. Nothing else changed.

Tests: `tests/yrs_yjs_equal.rs` (42 cases against real Yjs 13.6.33, both offset kinds; fixtures from
`tools/yjs-surrogate/gen.mjs`), `tests/room_depth_props.rs` (`a_split_surrogate_pair_reads_back_as_yjs_does`)
and `tests/room_depth.rs` (`a_split_character_is_stored_as_yjs_shows_it`).

Remove this directory and the `[patch.crates-io]` entry once an upstream yrs release carries the fix.

## Overflow checks

Release builds compile this crate with `overflow-checks = true` (root `Cargo.toml`,
`[profile.release.package.yrs]`). A length or offset that would wrap now panics, and the room contains the panic
(a live transaction reloads the room; a stored row holds it read-only) instead of storing a wrong state. On 20,000
typed edits and a 2,531-update replay the measured cost was nil.
