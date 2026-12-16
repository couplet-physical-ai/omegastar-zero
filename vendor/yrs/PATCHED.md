# yrs 0.28.0, patched

This directory is yrs 0.28.0 as published on crates.io (the `cargo` registry source, checksum in the
crates.io index). It carries one change and is wired in through `[patch.crates-io]` in the root `Cargo.toml`.

## The change (`src/block.rs`, `src/block_store.rs`, `src/store.rs`)

yrs 0.28 splits a string item inside a UTF-16 surrogate pair by keeping the whole pair on the left.
The Yjs rule is a commented-out TODO in `ItemContent::splice`.
The item's length then disagrees with its content.
Every update yrs encodes from it lists one clock too few,
so a stored row does not read back as what clients show.

Yjs (JS) replaces each half of a split pair with U+FFFD (`ContentString.splice`).
The patch does the same in `split_owned`, used by `ItemContent::splice` and `ItemContent::encode_slice`.
The first covers every split: remote integrate, block split and local edits.
The second covers diffs that start or end inside an item.

The two U+FFFD are 6 UTF-8 bytes where the pair was 4.
A document that counts text in bytes (yrs's default, `OffsetKind::Bytes`) caches each text's length in its parent.
`ItemPtr::splice_live` splits an integrated item, called from `BlockStore::split_block` and `Store::materialize`.
It adds that growth to the parent of a live, counted item,
and `BlockStore` carries the document's offset kind for it.
UTF-16 counts stay as they were, as in Yjs.
Nothing else changed.

Tests: `crates/omz-docmodel/tests/yrs_yjs_equal.rs` runs 42 cases against real Yjs 13.6.33 in both offset kinds.
Its fixtures come from `crates/omz-docmodel/tests/yjs_surrogate/gen.mjs`.

Remove this directory and the `[patch.crates-io]` entry once an upstream yrs release carries the fix.

## Overflow checks

Release builds compile this crate with `overflow-checks = true` (root `Cargo.toml`, `[profile.release.package.yrs]`).
A length or offset that would wrap now panics.
The room contains the panic instead of storing a wrong state:
a live transaction reloads the room, and a stored row holds it read-only.
On 20,000 typed edits and a 2,531-update replay the measured cost was nil.

## Lint markers

The repository lints do not apply to upstream code.
`.ignore` keeps `ast-grep` out of this tree.
Each upstream file that the prose check reads ends with one `nollm-ignore-file` comment line.
Those comment lines are the only other edits, and no code changed for them.
The licence is `LICENSE-MIT`, the upstream MIT text.
