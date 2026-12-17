//! Withdrawing: a requester takes back their own pending request on a page. Decided requests stay as they are,
//! and the answer is the same whether or not there was one, so withdrawing says nothing about the page.

use omz_core::{AppState, Result};
use serde_json::{Map, json};
use uuid::Uuid;

use crate::caller::Caller;
use crate::db;

/// `DELETE /pages/{id}/access-requests`: whether a pending request of the caller's was withdrawn.
pub async fn withdraw(state: &AppState, caller: &Caller, page: Uuid) -> Result<bool> {
    let mut tx = db::begin(state).await?;
    let gone: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM omz.docs_access_requests \
         WHERE page_id = $1 AND person_id = $2 AND status = 'pending' RETURNING id",
    )
    .bind(page)
    .bind(caller.person_id())
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = gone {
        let mut data = Map::new();
        data.insert("page_id".to_owned(), json!(page));
        db::audit(
            &mut tx,
            caller,
            "doc_access_request.withdrawn",
            &format!("access_request:{id}"),
            data,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(gone.is_some())
}
