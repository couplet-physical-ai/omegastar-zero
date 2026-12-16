//! Access list rows: grant keys in their stored form ([`principals::normalize`]), refusing new grants that name no
//! one, replacing a list's grants and reading them back with current labels.

use omz_core::{AppState, Result};
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use sqlx::{FromRow, PgConnection};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::error::{personal_private, principal_form};
use crate::principals::{self, Person, UnitKind, person_key};

/// A grant as a client sends it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsGrantIn)]
pub struct GrantIn {
    /// everyone | person:<uuid> | department:<uuid> | team:<uuid> | group:<uuid> | role:<name>
    pub principal: String,
    pub level: Level,
}

/// A stored grant with its current label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = DocsGrant)]
pub struct Grant {
    pub principal: String,
    /// everyone | person | department | team | group | role
    pub kind: String,
    /// What the key names after its kind: an id, or a role name (null for everyone).
    pub value: Option<String>,
    /// The current name.
    pub label: String,
    pub level: Level,
    /// The person a person grant names; null when People no longer has them.
    pub person: Option<Person>,
    /// Active people it covers now, where known: everyone and departments.
    pub member_count: Option<i64>,
    /// True for a department, team or group that no longer exists: it confers nothing (absent otherwise).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gone: Option<bool>,
}

/// Grants in their stored form, each principal once at its highest level, or one 422 `docs_principal_form` naming
/// every principal in no accepted form.
pub fn normalize_all(grants: &[GrantIn]) -> Result<Vec<(String, Level)>> {
    let mut out: Vec<(String, Level)> = Vec::with_capacity(grants.len());
    let mut bad = Vec::new();
    for grant in grants {
        let Some(key) = principals::normalize(&grant.principal) else {
            bad.push(grant.principal.clone());
            continue;
        };
        match out.iter_mut().find(|(principal, _)| *principal == key) {
            Some(existing) => existing.1 = existing.1.max(grant.level),
            None => out.push((key, grant.level)),
        }
    }
    if bad.is_empty() {
        Ok(out)
    } else {
        Err(principal_form(&bad))
    }
}

/// A new team space's access list: everyone view, the creator admin, the creator's department edit.
pub fn space_defaults(caller: &Caller) -> Vec<(String, Level)> {
    let mut out = vec![
        (principals::EVERYONE.to_owned(), Level::View),
        (person_key(caller.person_id()), Level::Admin),
    ];
    let department =
        caller.principals().keys.iter().find(|key| {
            principals::unit_of(key).is_some_and(|(kind, _)| kind == UnitKind::Department)
        });
    out.extend(department.map(|key| (key.clone(), Level::Edit)));
    out
}

/// Refuses grants new to `acl` (all of them for a new list) that name no one; a grant already there may stay
/// (a department that was removed, a person who left), a new one may not.
pub async fn check_new(
    conn: &mut PgConnection,
    state: &AppState,
    acl: Option<Uuid>,
    grants: &[(String, Level)],
) -> Result<()> {
    let keys: Vec<&str> = grants.iter().map(|(key, _)| key.as_str()).collect();
    let new: Vec<String> = sqlx::query_scalar(
        "SELECT k FROM unnest($2::text[]) k \
         WHERE NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = $1 AND g.principal = k)",
    )
    .bind(acl)
    .bind(&keys)
    .fetch_all(&mut *conn)
    .await?;
    principals::validate(conn, state, &new).await
}

/// Refuses `grants` for a list of space `space` when it is a personal space and they name anyone but its owner.
pub async fn check_private(
    conn: &mut PgConnection,
    space: Uuid,
    grants: &[(String, Level)],
) -> Result<()> {
    let owner: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT owner_id FROM omz.docs_spaces WHERE id = $1 AND kind = 'personal'",
    )
    .bind(space)
    .fetch_optional(conn)
    .await?;
    let Some(Some(owner)) = owner else {
        return Ok(());
    };
    let mine = person_key(owner);
    if grants.iter().all(|(principal, _)| *principal == mine) {
        Ok(())
    } else {
        Err(personal_private())
    }
}

/// A new access list holding `grants`; returns its id.
pub async fn new_acl(
    conn: &mut PgConnection,
    grants: &[(String, Level)],
    by: Option<Uuid>,
) -> Result<Uuid> {
    let id: Uuid = sqlx::query_scalar("INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id")
        .fetch_one(&mut *conn)
        .await?;
    replace(conn, id, grants, by).await?;
    Ok(id)
}

/// Makes `acl` hold exactly `grants`: grants that stay are updated in place, so only new ones are inserted.
pub async fn replace(
    conn: &mut PgConnection,
    acl: Uuid,
    grants: &[(String, Level)],
    by: Option<Uuid>,
) -> Result<()> {
    let principals: Vec<&str> = grants.iter().map(|(key, _)| key.as_str()).collect();
    let levels: Vec<i16> = grants.iter().map(|(_, level)| level.rank()).collect();
    sqlx::query("DELETE FROM omz.docs_acl_grants WHERE acl_id = $1 AND principal <> ALL($2)")
        .bind(acl)
        .bind(&principals)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "UPDATE omz.docs_acl_grants g SET level = u.l, granted_by = $4 \
         FROM unnest($2::text[], $3::int2[]) AS u(p, l) \
         WHERE g.acl_id = $1 AND g.principal = u.p AND g.level <> u.l",
    )
    .bind(acl)
    .bind(&principals)
    .bind(&levels)
    .bind(by)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, label, granted_by) \
         SELECT $1, u.p, u.l, coalesce(omz.docs_principal_label(u.p), ''), $4 \
         FROM unnest($2::text[], $3::int2[]) AS u(p, l) \
         WHERE NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = $1 AND g.principal = u.p)",
    )
    .bind(acl)
    .bind(&principals)
    .bind(&levels)
    .bind(by)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[derive(FromRow)]
struct GrantRow {
    principal: String,
    level: i16,
    label: Option<String>,
    stored_label: String,
    person: Option<Json<Person>>,
    member_count: Option<i64>,
    gone: bool,
}

/// The grants of `acl`, highest level first, then by principal. Team and group names come from the identity
/// provider; one it no longer lists is `gone`, labelled as it was when granted.
pub async fn list(conn: &mut PgConnection, state: &AppState, acl: Uuid) -> Result<Vec<Grant>> {
    let rows: Vec<GrantRow> = sqlx::query_as(
        "SELECT g.principal, g.level, omz.docs_principal_label(g.principal) AS label, g.label AS stored_label, \
                CASE WHEN g.principal LIKE 'person:%' THEN omz.docs_person_json(omz.docs_principal_id(g.principal)) \
                END AS person, \
                omz.docs_principal_members(g.principal) AS member_count, \
                omz.docs_principal_gone(g.principal) AS gone \
         FROM omz.docs_acl_grants g WHERE g.acl_id = $1 ORDER BY g.level DESC, g.principal",
    )
    .bind(acl)
    .fetch_all(conn)
    .await?;
    let directory = principals::directory(state).await;
    Ok(rows
        .into_iter()
        .map(|row| {
            let unit = principals::unit_of(&row.principal)
                .filter(|(kind, _)| *kind != UnitKind::Department)
                .map(|(kind, id)| directory.unit(id).filter(|unit| unit.kind == kind));
            let (label, gone) = match unit {
                Some(Some(unit)) => (unit.name.clone(), false),
                Some(None) => (row.stored_label, true),
                None => (row.label.unwrap_or(row.stored_label), row.gone),
            };
            let (kind, value) = match row.principal.split_once(':') {
                Some((kind, value)) => (kind.to_owned(), Some(value.to_owned())),
                None => (row.principal.clone(), None),
            };
            Grant {
                kind,
                value,
                label,
                level: Level::from_rank(row.level).unwrap_or(Level::View),
                person: row.person.map(|json| json.0),
                member_count: row.member_count,
                gone: gone.then_some(true),
                principal: row.principal,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{GrantIn, normalize_all};
    use crate::caller::Level;

    const ID: &str = "018f0000-0000-7000-8000-0000000000aa";

    fn grant(principal: &str, level: Level) -> GrantIn {
        GrantIn {
            principal: principal.to_owned(),
            level,
        }
    }

    #[test]
    fn grants_keep_each_principal_once_at_its_highest_level() {
        let grants = [
            grant(&format!("person:{}", ID.to_uppercase()), Level::View),
            grant("Everyone", Level::Comment),
            grant(&format!("person:{ID}"), Level::Edit),
            grant("everyone", Level::View),
        ];
        assert_eq!(
            normalize_all(&grants).unwrap(),
            [
                (format!("person:{ID}"), Level::Edit),
                ("everyone".to_owned(), Level::Comment)
            ]
        );
        assert_eq!(normalize_all(&[]).unwrap(), []);
    }

    #[test]
    fn grants_in_no_accepted_form_are_all_named() {
        let grants = [
            grant("everyone", Level::View),
            grant("b@x", Level::Edit),
            grant("a", Level::View),
        ];
        let error = normalize_all(&grants).unwrap_err();
        assert_eq!(error.body().error.code, "docs_principal_form");
        assert!(error.to_string().ends_with(": a, b@x"), "{error}");
    }

    #[test]
    fn grants_in_refuse_unknown_fields() {
        let ok: GrantIn =
            serde_json::from_str(r#"{"principal":"everyone","level":"edit"}"#).unwrap();
        assert_eq!(ok, grant("everyone", Level::Edit));
        assert!(
            serde_json::from_str::<GrantIn>(r#"{"principal":"everyone","level":"edit","x":1}"#)
                .is_err()
        );
        assert!(
            serde_json::from_str::<GrantIn>(r#"{"principal":"everyone","level":"owner"}"#).is_err()
        );
    }
}
