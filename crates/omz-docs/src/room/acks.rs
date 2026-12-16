//! Count acknowledgements (`?ack=1`, y-protocol message 102): a socket's update messages are numbered in read
//! order; message k is acknowledged once everything it carried is stored. Only the socket's writer sends them.

use std::collections::VecDeque;
use std::sync::{Mutex as StdMutex, MutexGuard, PoisonError};

use axum::body::Bytes;
use tokio::sync::Notify;
use yrs::StateVector;
use yrs::encoding::write::Write as _;
use yrs::sync::Message;
use yrs::updates::encoder::Encode as _;

use super::Taken;
use std::fmt;

/// y-protocol message tag of the count acknowledgement (payload: one varUint, the update messages stored).
pub const COUNT_TAG: u8 = 102;
/// y-protocol message tag of the near-full signal (payload: varUint bytes, then varUint limit).
pub const NEAR_FULL_TAG: u8 = 103;
/// The ticket of a message whose content the document does not hold yet (no store reaches it).
const UNSETTLED: u64 = u64::MAX;

/// `Message::Custom(102, varUint(n))`: n=0 → `66 01 00`, n=5 → `66 01 05`, n=300 → `66 02 ac 02`.
pub fn count_message(n: u64) -> Bytes {
    let mut payload = Vec::new();
    payload.write_var(n);
    Bytes::from(Message::Custom(COUNT_TAG, payload).encode_v1())
}

/// `Message::Custom(103, varUint(bytes) varUint(limit))`: the page is at `bytes` of its `limit`.
pub fn near_full_message(bytes: usize, limit: usize) -> Bytes {
    let mut payload = Vec::new();
    payload.write_var(bytes);
    payload.write_var(limit);
    Bytes::from(Message::Custom(NEAR_FULL_TAG, payload).encode_v1())
}

/// One `?ack=1` socket's book: the read side records, the writer sends what the stored counter covers.
#[derive(Default)]
pub struct Acks {
    book: StdMutex<Book>,
    nudge: Notify,
}

impl fmt::Debug for Acks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Acks").finish_non_exhaustive()
    }
}

#[derive(Default)]
struct Book {
    /// Update messages numbered so far
    counted: u64,
    /// (last message of a batch, ticket that stores it), oldest first; tickets never decrease
    queue: VecDeque<(u64, u64)>,
    /// What unsettled messages carried that the document lacks
    owed: StateVector,
    /// A message was not applied (read-only socket): no later message is ever acknowledged
    stopped: bool,
}

impl Book {
    // The document now holds what the unsettled messages carried: they are stored with `ticket`.
    fn settle(&mut self, ticket: u64) {
        for entry in self.queue.iter_mut().filter(|e| e.1 == UNSETTLED) {
            entry.1 = ticket;
        }
        self.owed = StateVector::default();
    }
}

fn lock(m: &StdMutex<Book>) -> MutexGuard<'_, Book> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Acks {
    /// What earlier messages carried that the document still lacks (the room settles them once it holds it).
    pub fn owed(&self) -> StateVector {
        lock(&self.book).owed.clone()
    }

    /// `n` update messages read and taken by the room as one batch; wakes the writer.
    pub fn record(&self, n: usize, taken: &Taken) {
        let mut b = lock(&self.book);
        let Some(ticket) = taken.ticket.filter(|_| !b.stopped) else {
            b.stopped = true;
            return;
        };
        b.counted += u64::try_from(n).unwrap_or(u64::MAX);
        let at = b.counted;
        let settled = taken.owed.is_empty();
        if settled {
            b.settle(ticket);
        } else {
            b.owed.clone_from(&taken.owed);
        }
        b.queue
            .push_back((at, if settled { ticket } else { UNSETTLED }));
        drop(b);
        self.nudge.notify_one();
    }

    /// The new count once `stored` tickets are stored, when it covers more messages than the last one sent.
    pub fn due(&self, stored: u64) -> Option<u64> {
        let mut b = lock(&self.book);
        let mut n = None;
        while let Some(&(at, _)) = b.queue.front().filter(|e| e.1 <= stored) {
            b.queue.pop_front();
            n = Some(at);
        }
        n
    }

    /// The ticket that stores every message recorded so far (`None`: nothing pending, or not storable yet).
    pub fn last_ticket(&self) -> Option<u64> {
        lock(&self.book)
            .queue
            .back()
            .map(|e| e.1)
            .filter(|t| *t != UNSETTLED)
    }

    /// Resolves after the next [`Acks::record`] (or at once if one happened since the last call).
    pub async fn nudged(&self) {
        self.nudge.notified().await;
    }
}

#[cfg(test)]
mod tests {
    use yrs::StateVector;

    use super::{Acks, COUNT_TAG, count_message};
    use crate::room::{Applied, Taken};

    fn taken(ticket: u64, owed: &[(u64, u32)]) -> Taken {
        Taken {
            applied: Applied {
                missing: false,
                added: false,
            },
            ticket: Some(ticket),
            owed: StateVector::from_iter(owed.iter().map(|(c, k)| (yrs::ClientID::new(*c), *k))),
        }
    }

    #[test]
    fn a_batch_lacking_content_is_acked_once_a_later_batch_settles_it() {
        let acks = Acks::default();
        acks.record(2, &taken(1, &[(7, 3)]));
        assert_eq!(acks.last_ticket(), None);
        assert!(!acks.owed().is_empty());
        assert_eq!(acks.due(u64::MAX - 1), None);
        acks.record(1, &taken(4, &[]));
        assert!(acks.owed().is_empty());
        assert_eq!(acks.last_ticket(), Some(4));
        assert_eq!(acks.due(3), None);
        assert_eq!(acks.due(4), Some(3));
        assert_eq!(acks.due(4), None);
    }

    #[test]
    fn counts_encode_as_varuint_custom_messages() {
        assert_eq!(COUNT_TAG, 102);
        assert_eq!(count_message(0).as_ref(), [102, 1, 0]);
        assert_eq!(count_message(300).as_ref(), [102, 2, 0xac, 0x02]);
    }
}
