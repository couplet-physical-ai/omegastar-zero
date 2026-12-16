//! A room document's compacted size against [`super::RoomStore::MAX_STATE_BYTES`].
//! It counts loaded bytes plus every update since, measured exactly at compactions and before refusing growth.
//! Deletions and shrinking writes pass.

use axum::http::StatusCode;
use yrs::updates::decoder::Decode as _;
use yrs::{ReadTxn, StateVector, Update};

use omz_core::{Error, Result};

/// The near-full signal goes out when the document reaches this share of its bound (percent).
pub const NEAR_FULL_PERCENT: usize = 75;

/// 413 `docs_page_full`: the write would leave the document `bytes` long, past `limit`.
pub fn page_full(bytes: usize, limit: usize) -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_page_full",
        message: format!("the page would be {bytes} bytes, past its limit of {limit} bytes"),
        hint: "Move content to child pages or delete some: deletions are always accepted.",
    }
}

/// Bytes of rows stored since the last snapshot that compact a bounded document (half its bound).
pub fn compact_bytes(limit: Option<usize>) -> Option<usize> {
    limit.map(|l| l / 2)
}

/// The compacted size of the document a transaction sees.
pub fn full_size(txn: &impl ReadTxn) -> usize {
    txn.encode_state_as_update_v1(&StateVector::default()).len()
}

// Whether any update inserts an element `sv` lacks (an undecodable one counts as growing).
fn adds_elements(sv: &StateVector, updates: &[&[u8]]) -> bool {
    updates
        .iter()
        .any(|u| Update::decode_v1(u).map_or(true, |u| inserts_past(&u, sv)))
}

fn inserts_past(u: &Update, sv: &StateVector) -> bool {
    u.insertions(true).iter().any(|(client, ranges)| {
        ranges
            .iter()
            .next_back()
            .is_some_and(|r| r.end > sv.get(client))
    })
}

#[derive(Debug, Default)]
pub struct Gauge {
    limit: Option<usize>,
    /// The size measured (or loaded) when `applied` was `at`
    base: usize,
    at: u64,
    /// Bytes of updates applied since the room was created
    applied: u64,
    /// At or past the near-full mark when last looked at
    near: bool,
    /// Crossed the near-full mark upwards: (bytes, limit) to announce
    signal: Option<(usize, usize)>,
}

impl Gauge {
    pub fn new(limit: Option<usize>) -> Self {
        Self {
            limit,
            ..Self::default()
        }
    }

    /// The document was loaded from `stored` bytes (snapshot plus later rows).
    pub fn loaded(&mut self, stored: usize) {
        self.base = stored;
        self.at = self.applied;
        self.near = self.is_near();
        self.signal = None;
    }

    pub fn bytes(&self) -> usize {
        self.base
            .saturating_add(usize::try_from(self.applied - self.at).unwrap_or(usize::MAX))
    }

    /// An update of `n` bytes was applied.
    pub fn grew(&mut self, n: usize) {
        self.applied += u64::try_from(n).unwrap_or(u64::MAX);
        self.look();
    }

    /// The document is exactly `exact` bytes now.
    pub fn rebase(&mut self, exact: usize) {
        self.base = exact;
        self.at = self.applied;
        self.look();
    }

    /// The near-full signal owed since the last call: (bytes, limit).
    pub fn take_signal(&mut self) -> Option<(usize, usize)> {
        self.signal.take()
    }

    /// (bytes, limit) while the document is at or past the near-full mark.
    pub fn near_now(&self) -> Option<(usize, usize)> {
        self.limit
            .filter(|_| self.is_near())
            .map(|l| (self.bytes(), l))
    }

    fn is_near(&self) -> bool {
        self.limit.is_some_and(|l| {
            self.bytes().saturating_mul(100) >= l.saturating_mul(NEAR_FULL_PERCENT)
        })
    }

    fn look(&mut self) {
        let near = self.is_near();
        if near && !self.near {
            self.signal = self.near_now();
        }
        self.near = near;
    }

    /// Before a peer's updates are applied: refused when they insert elements and the document plus them would
    /// pass the bound (measured exactly before refusing).
    pub fn admit(&mut self, txn: &impl ReadTxn, updates: &[&[u8]]) -> Result<()> {
        let Some(limit) = self.limit else {
            return Ok(());
        };
        let incoming: usize = updates.iter().map(|u| u.len()).sum();
        if self.bytes().saturating_add(incoming) <= limit
            || !adds_elements(&txn.state_vector(), updates)
        {
            return Ok(());
        }
        let exact = full_size(txn);
        self.rebase(exact);
        let after = exact.saturating_add(incoming);
        if after <= limit {
            Ok(())
        } else {
            Err(page_full(after, limit))
        }
    }

    /// Before a server transaction: its size, measured exactly when the estimate is past the bound.
    pub fn before_server(&mut self, txn: &impl ReadTxn) -> usize {
        if self.limit.is_some_and(|l| self.bytes() > l) {
            self.rebase(full_size(txn));
        }
        self.bytes()
    }

    /// After a server transaction produced `update`: refused when it grew the document past the bound.
    pub fn admit_produced(
        &mut self,
        txn: &impl ReadTxn,
        update: &[u8],
        before: usize,
    ) -> Result<()> {
        self.grew(update.len());
        let Some(limit) = self.limit else {
            return Ok(());
        };
        if self.bytes() <= limit || !adds_elements(&StateVector::default(), &[update]) {
            return Ok(());
        }
        let after = full_size(txn);
        self.rebase(after);
        if after <= limit || after <= before {
            Ok(())
        } else {
            Err(page_full(after, limit))
        }
    }
}

#[cfg(test)]
mod tests {
    use yrs::updates::decoder::Decode as _;
    use yrs::{Doc, ReadTxn as _, Text as _, Transact as _, Update};

    use super::{Gauge, compact_bytes, full_size};

    #[test]
    fn a_full_document_still_takes_deletions_but_not_insertions() {
        let doc = Doc::new();
        let text = doc.get_or_insert_text("t");
        text.insert(&mut doc.transact_mut(), 0, "hello world");
        let size = full_size(&doc.transact());
        let mut gauge = Gauge::new(Some(size));
        gauge.loaded(size);
        let other = Doc::new();
        let state = doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        other
            .transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        let before = other.transact().state_vector();
        let theirs = other.get_or_insert_text("t");
        theirs.remove_range(&mut other.transact_mut(), 0, 5);
        let delete = other.transact().encode_state_as_update_v1(&before);
        assert!(gauge.admit(&doc.transact(), &[&delete]).is_ok());
        let before = other.transact().state_vector();
        theirs.insert(&mut other.transact_mut(), 0, "more words");
        let insert = other.transact().encode_state_as_update_v1(&before);
        assert!(gauge.admit(&doc.transact(), &[&insert]).is_err());
    }

    #[test]
    fn the_near_full_signal_goes_out_once_per_crossing() {
        let mut gauge = Gauge::new(Some(100));
        gauge.loaded(0);
        gauge.grew(74);
        assert_eq!(gauge.take_signal(), None);
        assert_eq!(gauge.near_now(), None);
        gauge.grew(1);
        assert_eq!(gauge.take_signal(), Some((75, 100)));
        gauge.grew(1);
        assert_eq!(gauge.take_signal(), None);
        assert_eq!(gauge.near_now(), Some((76, 100)));
        gauge.rebase(10);
        gauge.grew(70);
        assert_eq!(gauge.take_signal(), Some((80, 100)));
        assert_eq!(Gauge::new(None).near_now(), None);
    }

    #[test]
    fn a_server_transaction_is_measured_exactly_only_past_the_bound() {
        let doc = Doc::new();
        let exact = full_size(&doc.transact());
        let mut at_bound = Gauge::new(Some(100));
        at_bound.loaded(100);
        assert_eq!(at_bound.before_server(&doc.transact()), 100);
        let mut past = Gauge::new(Some(100));
        past.loaded(101);
        assert_eq!(past.before_server(&doc.transact()), exact);
        let mut unbounded = Gauge::new(None);
        unbounded.loaded(5000);
        assert_eq!(unbounded.before_server(&doc.transact()), 5000);
    }

    #[test]
    fn a_bounded_document_compacts_at_half_its_bound() {
        assert_eq!(compact_bytes(Some(32 << 20)), Some(16 << 20));
        assert_eq!(compact_bytes(Some(7)), Some(3));
        assert_eq!(compact_bytes(None), None);
    }
}
