//! The `content_rev` rules of server-side writes: a whole-page write names the rev it read (or `overwrite`), block
//! ops may; either is applied only while the room still holds the state that rev was derived from.

use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use omz_docmodel::{Doc, FRAGMENT, read_full};
use yrs::{ReadTxn as _, StateVector, Transact as _, TransactionMut};

use crate::content;
use crate::derive;
use crate::room::store::DocRoom;
use crate::room::{Author, SERVER_ORIGIN, Written};

/// How long a write waits for the page's earlier edits to be stored before it reads the rev.
pub const PRE_WRITE_STORE_WAIT: Duration = Duration::from_secs(4);

/// The live head a write is decided against: its derived rev, state vector and document.
#[derive(Debug)]
pub struct Settled {
    pub rev: i64,
    pub sv: StateVector,
    pub doc: Doc,
}

/// Stores the page's earlier edits and derives them, so `rev` names the state `sv` holds (or a later one).
pub async fn settle(st: &AppState, room: &Arc<DocRoom>) -> Result<Settled> {
    room.wait_flushed(PRE_WRITE_STORE_WAIT)
        .await
        .map_err(not_applied)?;
    let (sv, doc) = snapshot(room).await?;
    let rev = match derive::refresh(room, Author::default()).await {
        Ok(Some(rev)) => rev,
        Ok(None) => content::stored_rev(st, room.id).await?,
        Err(e) => return Err(not_applied(e)),
    };
    Ok(Settled { rev, sv, doc })
}

async fn snapshot(room: &Arc<DocRoom>) -> Result<(StateVector, Doc)> {
    room.read_blocking(|_, g| {
        let txn = g.doc().transact();
        let doc = txn
            .get_xml_fragment(FRAGMENT)
            .map_or_else(Doc::empty, |frag| read_full(&txn, &frag).doc);
        (txn.state_vector(), doc)
    })
    .await
}

// Before a write applies anything, a slow store is contention: nothing of it was applied.
fn not_applied(e: Error) -> Error {
    if !matches!(
        e,
        Error::Domain {
            code: "room_store_slow",
            ..
        }
    ) {
        return e;
    }
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "db_busy",
        message: "the page's earlier edits are not stored yet; nothing of this write was applied"
            .into(),
        hint: "Nothing was written. Retry in a moment.",
    }
}

/// `409 docs_stale_rev`: the page moved past the rev the caller read.
pub fn stale(current: Option<i64>) -> Error {
    let at = current.map_or_else(
        || "it changed while writing".to_owned(),
        |r| format!("it is at content_rev {r}"),
    );
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_stale_rev",
        message: format!("the page changed since base_rev: {at}"),
        hint: "Re-read the page and retry with its content_rev. On a page people are editing, send block ops \
               (POST /api/v1/docs/pages/{id}/ops) for a local change instead.",
    }
}

fn rev_required() -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_base_rev_required",
        message: "this page has content: send base_rev (its content_rev) or \"overwrite\": true"
            .into(),
        hint: "Read the page first (GET /api/v1/docs/pages/{id} returns content_rev), or send block ops for a \
               local change.",
    }
}

/// Empty, or one empty paragraph.
pub fn is_blank(doc: &Doc) -> bool {
    let blocks = doc.blocks();
    blocks.len() <= 1
        && blocks
            .iter()
            .all(|b| b.kind == "paragraph" && b.content.is_empty())
}

/// What a whole-page write was based on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Base {
    /// The `content_rev` the caller read, if it sent one
    Read(Option<i64>),
    /// A deliberate blind replace
    Overwrite,
}

/// The state a whole-page write must still find: None for a deliberate blind replace.
pub fn expect_put(at: &Settled, base: Base) -> Result<Option<StateVector>> {
    match base {
        Base::Overwrite => Ok(None),
        Base::Read(Some(b)) if b == at.rev => Ok(Some(at.sv.clone())),
        Base::Read(Some(_)) => Err(stale(Some(at.rev))),
        Base::Read(None) if is_blank(&at.doc) => Ok(Some(at.sv.clone())),
        Base::Read(None) => Err(rev_required()),
    }
}

/// Block ops check `base_rev` only when one is sent.
pub fn expect_ops(at: &Settled, base: i64) -> Result<StateVector> {
    if base == at.rev {
        Ok(at.sv.clone())
    } else {
        Err(stale(Some(at.rev)))
    }
}

/// Runs `f` in the room on the blocking pool only while the document is still at `expect` (else `docs_stale_rev`),
/// decided under the room lock.
pub async fn transact_if<R: Send + 'static>(
    room: &Arc<DocRoom>,
    author: Author,
    expect: Option<StateVector>,
    f: impl FnOnce(&mut TransactionMut<'_>) -> R + Send + 'static,
) -> Result<(R, Written)> {
    let (out, written) = room
        .transact_stored_blocking(SERVER_ORIGIN, author, move |txn| {
            if expect.is_some_and(|sv| txn.state_vector() != sv) {
                return Err(stale(None));
            }
            Ok(f(txn))
        })
        .await?;
    out.map(|o| (o, written))
}

#[cfg(test)]
mod tests {
    use omz_docmodel::{Doc, from_markdown};
    use yrs::StateVector;

    use super::{Base, Settled, expect_ops, expect_put, is_blank};

    fn at(doc: Doc) -> Settled {
        Settled {
            rev: 4,
            sv: StateVector::default(),
            doc,
        }
    }

    fn code(e: &omz_core::Error) -> &'static str {
        if let omz_core::Error::Domain { code, .. } = e {
            return code;
        }
        "other"
    }

    #[test]
    fn a_whole_page_write_names_the_rev_it_read_or_overwrites() {
        let full = at(from_markdown("words"));
        assert!(expect_put(&full, Base::Read(Some(4))).unwrap().is_some());
        assert!(expect_put(&full, Base::Overwrite).unwrap().is_none());
        assert_eq!(
            code(&expect_put(&full, Base::Read(Some(3))).unwrap_err()),
            "docs_stale_rev"
        );
        assert_eq!(
            code(&expect_put(&full, Base::Read(None)).unwrap_err()),
            "docs_base_rev_required"
        );
        let blank = at(Doc::empty());
        assert!(is_blank(&blank.doc));
        assert!(!is_blank(&full.doc));
        assert!(expect_put(&blank, Base::Read(None)).unwrap().is_some());
    }

    #[test]
    fn block_ops_match_the_rev_they_name() {
        let full = at(from_markdown("words"));
        assert!(expect_ops(&full, 4).is_ok());
        assert_eq!(code(&expect_ops(&full, 5).unwrap_err()), "docs_stale_rev");
    }
}
