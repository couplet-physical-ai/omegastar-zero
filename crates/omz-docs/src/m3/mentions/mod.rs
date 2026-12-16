//! Mentions: the people a page body (its `mention` nodes) or a comment (`@[Name](person:<uuid>)`) names by id,
//! the `docs_mentions` rows that remember them, and the `mention` notifications only new rows send.
//! A re-save that keeps a mention adds no row, so nobody is told twice.

use omz_core::{AppState, Result};
use omz_docmodel::{Doc, People, mentions as named};
use omz_mentions::markup;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::{self, Tx, acl};
use crate::m3::notify::{self, Kind, Outgoing};
use crate::principals::visible_ids;

/// The people a comment names by id, each once in order:
/// its markdown's `@[Name](person:<uuid>)` markup, then its body's mention nodes.
pub fn comment_people(markdown: Option<&str>, doc: &Doc) -> Vec<Uuid> {
    let mut out: Vec<Uuid> = markdown.map_or_default(markup::people);
    for id in named(doc) {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// The People lookup for `addresses` (trimmed, lower case): the active holder's id for each,
/// and every address a person row holds.
pub async fn people_for(state: &AppState, addresses: &[String]) -> Result<People> {
    let mut people = People::default();
    if addresses.is_empty() {
        return Ok(people);
    }
    let rows: Vec<(Uuid, String, bool)> = sqlx::query_as(
        "SELECT id, lower(email), active FROM omz.people WHERE lower(email) = ANY($1)",
    )
    .bind(addresses)
    .fetch_all(state.db()?.pool())
    .await?;
    for (id, email, active) in rows {
        if active {
            people.ids.insert(email.clone(), id.to_string());
        }
        people.known.insert(email);
    }
    Ok(people)
}

/// Makes the body rows of `page` name exactly the active people `doc` mentions:
/// rows of people it stops naming go, people it newly names get one. Returns those added, the only ones to tell.
pub async fn sync_body(tx: &mut Tx, caller: &Caller, page: Uuid, doc: &Doc) -> Result<Vec<Uuid>> {
    let ids = named(doc);
    sqlx::query(
        "DELETE FROM omz.docs_mentions WHERE page_id = $1 AND comment_id IS NULL AND NOT (person_id = ANY($2))",
    )
    .bind(page)
    .bind(&ids)
    .execute(&mut **tx)
    .await?;
    let active = visible_ids(tx, &ids).await?;
    let added: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO omz.docs_mentions (page_id, person_id, mentioned_by, api_key_id, via_agent) \
         SELECT $1, p, $3, $4, $5 FROM unnest($2::uuid[]) p \
         WHERE NOT EXISTS (SELECT 1 FROM omz.docs_mentions m \
                           WHERE m.page_id = $1 AND m.comment_id IS NULL AND m.person_id = p) \
         ON CONFLICT DO NOTHING RETURNING person_id",
    )
    .bind(page)
    .bind(&active)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .fetch_all(&mut **tx)
    .await?;
    Ok(in_order(&ids, &added))
}

/// [`sync_body`] for comment `comment` on `page`, naming `ids`.
pub async fn sync_comment(
    conn: &mut PgConnection,
    caller: &Caller,
    (page, comment): (Uuid, Uuid),
    ids: &[Uuid],
) -> Result<Vec<Uuid>> {
    sqlx::query(
        "DELETE FROM omz.docs_mentions WHERE comment_id = $1 AND NOT (person_id = ANY($2))",
    )
    .bind(comment)
    .bind(ids)
    .execute(&mut *conn)
    .await?;
    let active = visible_ids(&mut *conn, ids).await?;
    let added: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO omz.docs_mentions (page_id, comment_id, person_id, mentioned_by, api_key_id, via_agent) \
         SELECT $1, $2, p, $4, $5, $6 FROM unnest($3::uuid[]) p \
         ON CONFLICT DO NOTHING RETURNING person_id",
    )
    .bind(page)
    .bind(comment)
    .bind(&active)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .fetch_all(&mut *conn)
    .await?;
    Ok(in_order(ids, &added))
}

/// The members of `added` in the order `ids` names them.
fn in_order(ids: &[Uuid], added: &[Uuid]) -> Vec<Uuid> {
    ids.iter()
        .copied()
        .filter(|id| added.contains(id))
        .collect()
}

/// People told of a mention in `page`'s body within the last hour, whom a retype does not tell again.
async fn told_lately(state: &AppState, page: Uuid) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT person_id FROM omz.notify_inbox WHERE kind = 'docs.mention' AND data ->> 'page_id' = $1 \
         AND data ->> 'comment_id' IS NULL AND created_at > now() - interval '1 hour'",
    )
    .bind(page.to_string())
    .fetch_all(state.db()?.pool())
    .await?)
}

/// After a save of page `page` by `caller`, the body rows follow `doc`.
/// The people it newly mentions who can view the page are told, at most once an hour and never the caller.
/// Derive calls it with the content it stored. Returns how many were told.
pub async fn body_saved(state: &AppState, caller: &Caller, page: Uuid, doc: &Doc) -> Result<usize> {
    let context = notify::excerpt(&omz_docmodel::to_text(doc));
    let items = named(doc)
        .into_iter()
        .map(|person| Outgoing {
            excerpt: context.clone(),
            ..Outgoing::new(person, Kind::Mention, page)
        })
        .collect();
    let mut plan = notify::prepare(state, &[caller.person_id()], items).await?;
    let lately = told_lately(state, page).await?;
    let mut tx = db::begin(state).await?;
    acl::page_in(&mut tx, caller, page).await?;
    let added = sync_body(&mut tx, caller, page, doc).await?;
    plan.retain(|item| added.contains(&item.person_id) && !lately.contains(&item.person_id));
    let sent = notify::insert_in(&mut tx, caller, &plan).await?;
    tx.commit().await?;
    notify::announce(state, caller.person_id(), &sent).await;
    Ok(sent.len())
}

#[cfg(test)]
mod tests {
    use omz_docmodel::from_markdown;
    use uuid::Uuid;

    use super::{comment_people, in_order};

    const BO: &str = "01930000-0000-7000-8000-0000000000b0";
    const CY: &str = "01930000-0000-7000-8000-0000000000c0";

    #[test]
    fn a_comment_names_its_markup_people_then_its_nodes_once() {
        let bo = Uuid::parse_str(BO).unwrap();
        let cy = Uuid::parse_str(CY).unwrap();
        let text = format!("ask @[Cy](person:{CY}) and @[Bo](person:{BO}), @[Cy](person:{CY})");
        let doc = from_markdown(&text);
        assert_eq!(comment_people(Some(&text), &doc), vec![cy, bo]);
        assert_eq!(comment_people(None, &doc), vec![cy, bo]);
        let other = from_markdown(&format!("@[Bo](person:{BO})"));
        assert_eq!(
            comment_people(Some("hi @[Cy](person:".to_owned().as_str()), &other),
            vec![bo]
        );
        assert_eq!(
            comment_people(None, &from_markdown("plain")),
            Vec::<Uuid>::new()
        );
    }

    #[test]
    fn added_people_keep_the_order_the_body_names_them() {
        let [a, b, c] = [1, 2, 3].map(Uuid::from_u128);
        assert_eq!(in_order(&[c, a, b], &[b, c]), vec![c, b]);
        assert_eq!(in_order(&[a], &[]), Vec::<Uuid>::new());
    }
}
