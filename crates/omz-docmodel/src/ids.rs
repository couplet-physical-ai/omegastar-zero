//! Block ids: filled when missing, re-issued when duplicated (the first occurrence in document order keeps its id).
use crate::model::Node;
use crate::schema::Schema;
use serde_json::Value;
use std::cell::Cell;
use std::collections::HashSet;

/// Ids are base-36 digits, `[0-9a-z]`.
const RADIX: u32 = 36;
const ID_LEN: usize = 10;

thread_local! {
    static SEEDED: Cell<Option<u64>> = const { Cell::new(None) };
}

/// Tests only: this thread's fresh ids come from a splitmix64 stream seeded with `seed` (`None`: the CSPRNG again),
/// so a property case reproduces from its seed. The product never calls it.
#[doc(hidden)]
pub fn seed_new_block_ids(seed: Option<u64>) {
    SEEDED.with(|s| s.set(seed));
}

fn seeded_bytes() -> Option<[u8; 16]> {
    SEEDED.with(|s| {
        let mut x = s.get()?;
        let mut out = [0u8; 16];
        for half in out.chunks_mut(8) {
            x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = x;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            half.copy_from_slice(&(z ^ (z >> 31)).to_le_bytes());
        }
        s.set(Some(x));
        Some(out)
    })
}

/// A fresh block id: 10 characters of `[0-9a-z]` from the OS CSPRNG (via uuid v4), like the editor's `newBlockId`.
pub fn new_block_id() -> String {
    let bytes = seeded_bytes().unwrap_or_else(|| uuid::Uuid::new_v4().into_bytes());
    bytes
        .iter()
        .take(ID_LEN)
        .filter_map(|b| char::from_digit(u32::from(*b) % RADIX, RADIX))
        .collect()
}

/// A block id derived from a Yjs item id, so a block without one reads the same id every time.
pub(crate) fn derived_block_id(client: u64, clock: u32) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in client.to_le_bytes().into_iter().chain(clock.to_le_bytes()) {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    let mut out = String::with_capacity(ID_LEN);
    for _ in 0..ID_LEN {
        out.extend(char::from_digit(
            u32::try_from(h % u64::from(RADIX)).unwrap_or(0),
            RADIX,
        ));
        h /= 36;
        h ^= h.rotate_left(29).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
    out
}

/// True when `s` matches the schema's blockId pattern (`^[A-Za-z0-9_-]{6,64}$`).
pub(crate) fn is_block_id(s: &str) -> bool {
    (6..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Ids already used in a document plus the policy to fill the rest.
#[derive(Default)]
pub(crate) struct IdFiller {
    seen: HashSet<String>,
    /// Ids a fresh id must not take though no node here keeps them (a stored page's deleted blocks).
    pub avoid: HashSet<String>,
    /// Derive new ids from the previous id in document order instead of the CSPRNG (stable re-reads).
    pub deterministic: bool,
    last: String,
}

impl IdFiller {
    /// Ids that new ones must not collide with (ops inserting into an existing doc).
    pub(crate) fn with_existing(ids: impl IntoIterator<Item = String>) -> IdFiller {
        IdFiller {
            seen: ids.into_iter().collect(),
            ..IdFiller::default()
        }
    }

    /// Fills `blockId` on `node` and its descendants (pre-order, so the first duplicate keeps its id).
    pub(crate) fn fill(&mut self, schema: &Schema, node: &mut Node) {
        if schema.has_block_id(&node.kind) {
            let current = node
                .block_id()
                .filter(|s| is_block_id(s) && !self.seen.contains(*s))
                .map(String::from);
            let id = current.unwrap_or_else(|| self.fresh());
            self.seen.insert(id.clone());
            self.last.clone_from(&id);
            node.attrs.insert("blockId".into(), Value::String(id));
        }
        for child in &mut node.content {
            self.fill(schema, child);
        }
    }

    fn fresh(&self) -> String {
        let mut salt: u32 = 0;
        loop {
            salt += 1;
            let id = if self.deterministic {
                derived_from(&self.last, salt)
            } else {
                new_block_id()
            };
            if !self.seen.contains(&id) && !self.avoid.contains(&id) {
                return id;
            }
        }
    }
}

/// `"Q3 Plan: Goals & risks"` → `"q3-plan-goals-risks"` (ASCII, at most 48 characters).
pub fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 48 {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn derived_from(anchor: &str, salt: u32) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in anchor.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    derived_block_id(h, salt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_short_valid_and_distinct() {
        let a = new_block_id();
        assert_eq!(a.len(), 10);
        assert!(is_block_id(&a));
        assert_ne!(a, new_block_id());
        let d = derived_block_id(42, 7);
        assert!(is_block_id(&d));
        assert_eq!(d, derived_block_id(42, 7));
        assert_ne!(d, derived_block_id(42, 8));
        assert_eq!(slug("Q3 Plan: Goals & risks!"), "q3-plan-goals-risks");
    }
}
