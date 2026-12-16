//! "Would more people be able to read this?", shared by every path that puts a page's text somewhere else (copy,
//! template from a page). Decided at principal level, so conservative: groups are never expanded.

use axum::http::StatusCode;
use omz_core::{Error, Result};
use sqlx::PgConnection;
use uuid::Uuid;

/// Who can read something: the viewers of an effective access list plus the admins of its space's list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::FromRow)]
pub struct Readers {
    pub acl_id: Uuid,
    pub space_acl: Uuid,
}

/// Where the text would go: the readers of a list, or everyone (a global template).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Audience {
    Readers(Readers),
    Everyone,
}

/// The principals that could read `to` but not `from`, sorted; empty = no widening.
pub async fn added(conn: &mut PgConnection, from: Readers, to: Audience) -> Result<Vec<String>> {
    let (everyone, dst) = match to {
        Audience::Readers(r) => (false, r),
        Audience::Everyone => (true, from),
    };
    Ok(sqlx::query_scalar(
        "WITH src AS ( \
           SELECT principal FROM omz.docs_acl_grants WHERE acl_id = $1 \
           UNION SELECT principal FROM omz.docs_acl_grants WHERE acl_id = $2 AND level = 4), \
         dst AS ( \
           SELECT principal FROM omz.docs_acl_grants WHERE NOT $5 AND acl_id = $3 \
           UNION SELECT principal FROM omz.docs_acl_grants WHERE NOT $5 AND acl_id = $4 AND level = 4 \
           UNION SELECT 'everyone' WHERE $5) \
         SELECT principal FROM dst \
         WHERE NOT EXISTS (SELECT 1 FROM src WHERE principal = 'everyone') \
           AND principal NOT IN (SELECT principal FROM src) \
         ORDER BY principal",
    )
    .bind(from.acl_id)
    .bind(from.space_acl)
    .bind(dst.acl_id)
    .bind(dst.space_acl)
    .bind(everyone)
    .fetch_all(conn)
    .await?)
}

/// The readers of page `id` (live or trashed).
pub async fn page_readers(conn: &mut PgConnection, id: Uuid) -> Result<Option<Readers>> {
    Ok(sqlx::query_as(
        "SELECT p.acl_id, s.acl_id AS space_acl FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = $1",
    )
    .bind(id)
    .fetch_optional(conn)
    .await?)
}

/// The readers of space `id`, who also read its space templates.
pub async fn space_readers(conn: &mut PgConnection, id: Uuid) -> Result<Option<Readers>> {
    Ok(
        sqlx::query_as("SELECT acl_id, acl_id AS space_acl FROM omz.docs_spaces WHERE id = $1")
            .bind(id)
            .fetch_optional(conn)
            .await?,
    )
}

/// Which of `from` let fewer principals read than `to`.
pub async fn widening(
    conn: &mut PgConnection,
    from: &[Readers],
    to: Audience,
) -> Result<Vec<Readers>> {
    let mut wide = Vec::new();
    for r in from {
        if !added(&mut *conn, *r, to).await?.is_empty() {
            wide.push(*r);
        }
    }
    Ok(wide)
}

/// `widen: true` answers the caller's `admin` check; without it a widening write is `refused`.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub fn allow(admin: Result<()>, widens: bool, widen: bool, refused: Error) -> Result<()> {
    if widen {
        return admin;
    }
    if widens {
        return Err(refused);
    }
    Ok(())
}

/// 409 `code`: the `what` would let more people read the page than the page does.
pub fn refused(code: &'static str, what: &str, hint: &'static str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code,
        message: format!("this {what} would let more people read the page than the page does"),
        hint,
    }
}

#[cfg(test)]
mod tests {
    use omz_core::Error;

    use super::{allow, refused};

    #[test]
    fn widen_needs_admin_and_a_widening_write_is_refused_without_it() {
        let no = || refused("docs_copy_widens", "copy", "h");
        assert!(allow(Ok(()), false, false, no()).is_ok());
        assert!(allow(Ok(()), true, false, no()).is_err());
        assert!(allow(Ok(()), true, true, no()).is_ok());
        assert!(allow(Err(Error::Unauthorized), false, true, no()).is_err());
        assert!(allow(Err(Error::Unauthorized), false, false, no()).is_ok());
        assert!(
            matches!(no(), Error::Domain { status, code: "docs_copy_widens", .. } if status.as_u16() == 409)
        );
    }
}
