//! Share notifications: the people an access change newly names by person key hear, once,
//! that the page was shared with them.
//! Plan before the write's transaction, keep only the people the write added,
//! store the audit row before the write's own and announce after the commit;
//! the view check runs after the grant is in.

use std::collections::HashSet;

use omz_core::{AppState, Result};
use serde_json::json;
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::Tx;
use crate::m3::notify::{self, Kind, Outgoing, Prepared};

/// The people `after` names by person key who `before` did not name, with their new level, in `after`'s order.
pub fn added(before: &[(String, Level)], after: &[(String, Level)]) -> Vec<(Uuid, Level)> {
    let old: HashSet<&str> = before.iter().map(|(key, _)| key.as_str()).collect();
    let mut seen: HashSet<Uuid> = HashSet::new();
    after
        .iter()
        .filter(|(key, _)| !old.contains(key.as_str()))
        .filter_map(|(key, level)| {
            let id = Uuid::parse_str(key.strip_prefix("person:")?).ok()?;
            seen.insert(id).then_some((id, *level))
        })
        .collect()
}

/// Before the write: a `share` item for each added person, never the caller;
/// the view check waits for [`insert_in`].
pub async fn plan(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    people: &[(Uuid, Level)],
) -> Result<Prepared> {
    notify::prepare_deferred(state, &[caller.person_id()], outgoing(page, people)).await
}

/// Inside the write, after the grants and before its own audit: the people who can view the page now.
pub async fn insert_in(tx: &mut Tx, caller: &Caller, plan: &Prepared) -> Result<Vec<Outgoing>> {
    notify::insert_in(tx, caller, plan).await
}

/// After an access change on `page` has committed: [`added`] people who can view it now are told. Returns how
/// many were told.
pub async fn shared(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    before: &[(String, Level)],
    after: &[(String, Level)],
) -> Result<usize> {
    notify::send(state, caller, outgoing(page, &added(before, after))).await
}

fn outgoing(page: Uuid, people: &[(Uuid, Level)]) -> Vec<Outgoing> {
    people
        .iter()
        .map(|(person, level)| {
            let mut item = Outgoing::new(*person, Kind::Share, page);
            item.data.insert("level".to_owned(), json!(level.name()));
            item
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::added;
    use crate::caller::Level;

    #[test]
    fn only_newly_named_people_count_once() {
        let a = Uuid::from_u128(0xa);
        let b = Uuid::from_u128(0xb);
        let key = |id: Uuid| format!("person:{id}");
        let before = vec![(key(a), Level::View), ("everyone".to_owned(), Level::View)];
        let after = vec![
            (key(a), Level::Edit),
            (key(b), Level::Comment),
            (key(b), Level::Edit),
            ("everyone".to_owned(), Level::View),
            ("department:x".to_owned(), Level::View),
            ("person:not-a-uuid".to_owned(), Level::View),
        ];
        assert_eq!(added(&before, &after), vec![(b, Level::Comment)]);
        assert_eq!(added(&after, &before), Vec::new());
        assert_eq!(added(&[], &[(key(a), Level::View)]), vec![(a, Level::View)]);
    }
}
