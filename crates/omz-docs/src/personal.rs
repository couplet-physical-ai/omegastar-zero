//! Personal spaces: one `~name` space per person, made on their first `docs.me_get`, visible only to them (server
//! admins included: `shared` is false, so every list and access check passes them by).

use omz_core::{AppState, Error, Result};
use omz_docmodel::keys as key_rules;
use serde_json::Map;
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db;
use crate::moves::lock::busy;
use crate::principals::person_key;
use crate::spaces::{self, NewSpace, Space};

/// The caller's personal space; true when made now, with the caller as its only admin.
/// Idempotent: a racing maker's space is answered, and one left deleted comes back.
pub async fn ensure(state: &AppState, c: &Caller) -> Result<(bool, Space)> {
    let person = c.person_id();
    if let Some(id) = own(state, c, person).await? {
        return Ok((false, spaces::fetch(state, c, id).await?));
    }
    let made = make(state, c, person).await;
    match (made, own(state, c, person).await?) {
        (Ok(id), _) => Ok((true, spaces::fetch(state, c, id).await?)),
        (Err(_), Some(id)) => Ok((false, spaces::fetch(state, c, id).await?)),
        (Err(e), None) => Err(e),
    }
}

async fn own(state: &AppState, c: &Caller, person: Uuid) -> Result<Option<Uuid>> {
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, deleted_at IS NOT NULL FROM omz.docs_spaces WHERE owner_id = $1 AND kind = 'personal'",
    )
    .bind(person)
    .fetch_optional(state.db()?.pool())
    .await?;
    match row {
        Some((id, true)) => untrash(state, c, id).await.map(Some),
        r => Ok(r.map(|r| r.0)),
    }
}

async fn untrash(state: &AppState, c: &Caller, id: Uuid) -> Result<Uuid> {
    let mut tx = db::begin(state).await?;
    let done = sqlx::query(
        "UPDATE omz.docs_spaces SET deleted_at = NULL, deleted_by = NULL, tree_rev = tree_rev + 1 \
         WHERE id = $1 AND deleted_at IS NOT NULL",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() > 0 {
        db::audit(
            &mut tx,
            c,
            "docs.space_restored",
            &format!("space:{id}"),
            Map::new(),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(id)
}

async fn make(state: &AppState, c: &Caller, person: Uuid) -> Result<Uuid> {
    let key = free_key(state, &c.principals().email).await?;
    let grants = vec![(person_key(person), Level::Admin)];
    let name = Some(c.principals().name.clone())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| key.clone());
    let b = NewSpace {
        name,
        ..NewSpace::default()
    };
    spaces::create_space(state, c, &b, (&key, "personal", Some(person)), &grants)
        .await
        .map_err(busy)
}

/// `~` and the address's local part, lower case, keeping letters, digits, `.`, `-` and `_` (at most 56).
pub fn base_key(email: &str) -> String {
    let local = email.split('@').next().unwrap_or_default().to_lowercase();
    let clean: String = local
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || ".-_".contains(*ch))
        .take(56)
        .collect();
    format!("~{}", clean.trim_start_matches(['.', '-', '_']))
}

/// The candidates for a personal key: the base, then the base with 1 to 99.
pub fn candidates(email: &str) -> impl Iterator<Item = String> {
    let base = base_key(email);
    (0..100u32).map(move |n| {
        if n == 0 {
            base.clone()
        } else {
            format!("{base}{n}")
        }
    })
}

async fn free_key(state: &AppState, email: &str) -> Result<String> {
    let pool = state.db()?.pool();
    for k in candidates(email).filter(|k| key_rules::is_personal_key(k.as_bytes())) {
        let taken: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM omz.docs_spaces WHERE key = $1)")
                .bind(&k)
                .fetch_one(pool)
                .await?;
        if !taken {
            return Ok(k);
        }
    }
    Err(Error::BadRequest {
        code: "docs_space_key_invalid",
        message: "could not derive a personal space key from your email".to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::{base_key, candidates};

    #[test]
    fn personal_keys_come_from_the_local_part() {
        assert_eq!(base_key("Ana.Lopez@example.org"), "~ana.lopez");
        assert_eq!(base_key("_x+y@example.org"), "~xy");
        assert_eq!(base_key(&format!("{}@e.org", "a".repeat(70))).len(), 57);
        let all: Vec<String> = candidates("ana@e.org").collect();
        assert_eq!(all.len(), 100);
        assert_eq!(all.first().map(String::as_str), Some("~ana"));
        assert_eq!(all.get(1).map(String::as_str), Some("~ana1"));
        assert_eq!(all.last().map(String::as_str), Some("~ana99"));
    }
}
