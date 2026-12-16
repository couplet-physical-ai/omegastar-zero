//! Each person reaches the ERP with their own `ERPNext` user and key, made on first use through the bridge
//! and kept encrypted. The OMZ service key only provisions people; it never makes a person's call.

use axum::http::StatusCode;
use omz_core::{Actor, AppState, Error};
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::frappe::Frappe;
use crate::model::{ErpError, ErpResult};
use crate::store::{self, Engine, Phase};
use crate::{crypto, engine};

/// A stored key: the ERP user, the sealed key, the permissions and the roles it was issued for.
type Stored = (String, Vec<u8>, Vec<String>, Vec<String>);

/// The caller as the ERP knows them.
#[derive(Debug, Clone)]
pub(crate) struct Session {
    pub(crate) person: Uuid,
    pub(crate) user: String,
    pub(crate) frappe: Frappe,
    pub(crate) engine: Engine,
}

/// Who the caller is: their person id, email and the permissions that decide their ERP roles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Caller {
    pub(crate) person: Uuid,
    pub(crate) email: Option<String>,
    pub(crate) permissions: Vec<String>,
    /// A session carries every role of the person; an API key only its scopes.
    pub(crate) complete: bool,
}

/// The `erp:*` permissions among `roles`, with `admin` standing for all of them.
pub(crate) fn relevant(roles: &[String]) -> Vec<String> {
    let mut found: Vec<String> = roles
        .iter()
        .filter(|role| role.starts_with("erp:") || role.as_str() == "admin")
        .cloned()
        .collect();
    found.sort();
    found.dedup();
    found
}

/// The caller behind `actor`, or why it cannot use ERP documents.
pub(crate) fn caller(actor: &Actor) -> ErpResult<Caller> {
    match actor {
        Actor::User { id, email, roles } => Ok(Caller {
            person: *id,
            email: Some(email.clone()),
            permissions: relevant(roles),
            complete: true,
        }),
        Actor::ApiKey { owner, scopes, .. } => Ok(Caller {
            person: *owner,
            email: None,
            permissions: relevant(scopes),
            complete: false,
        }),
        Actor::Anonymous => Err(ErpError::Core(Error::Unauthorized)),
        Actor::Setup | Actor::LocalRoot => Err(ErpError::Core(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "erp_needs_person",
            message: "ERP documents are read and written as a person".to_owned(),
            hint: "Sign in (omzero login) or use an API key of a person with an erp permission.",
        })),
    }
}

/// Whether the stored key must be issued again for `caller`.
pub(crate) fn stale(caller: &Caller, stored: Option<&[String]>) -> bool {
    match stored {
        None => true,
        Some(have) if caller.complete => have != caller.permissions.as_slice(),
        Some(have) => caller.permissions.iter().any(|p| !have.contains(p)),
    }
}

/// The permissions to store after provisioning: a session's own, or the union for an API key.
pub(crate) fn merged(caller: &Caller, stored: Option<&[String]>) -> Vec<String> {
    let mut all = caller.permissions.clone();
    if !caller.complete {
        all.extend(stored.unwrap_or_default().iter().cloned());
    }
    all.sort();
    all.dedup();
    all
}

#[derive(Debug, Deserialize)]
struct Provisioned {
    user: String,
    api_key: String,
    api_secret: String,
    #[serde(default)]
    roles: Vec<String>,
}

/// The installed, running engine, or why ERP calls cannot be made.
pub(crate) async fn running(state: &AppState) -> ErpResult<Engine> {
    let engine = store::load(state).await?;
    if engine.phase != Phase::Installed {
        return Err(ErpError::Core(store::not_installed()));
    }
    if !engine.enabled {
        return Err(ErpError::Core(Error::Domain {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "erp_disabled",
            message: "an admin turned the ERP off".to_owned(),
            hint: "An admin turns it on with erp.admin_enable (omzero erp admin-enable).",
        }));
    }
    Ok(engine)
}

/// The caller's session, issuing their key first when they have none or their permissions changed.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn session(state: &AppState, actor: &Actor) -> ErpResult<Session> {
    let caller = caller(actor)?;
    if caller.permissions.is_empty() {
        return Err(ErpError::Core(Error::Forbidden {
            permission: crate::READ.to_owned(),
        }));
    }
    let engine = running(state).await?;
    let row = sqlx::query(
        "SELECT erp_user, key_encrypted, permissions, roles FROM omz.erp_keys WHERE person_id = $1",
    )
    .bind(caller.person)
    .fetch_optional(state.db()?.pool())
    .await?;
    let stored: Option<Stored> = match row {
        Some(row) => Some((
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get(3)?,
        )),
        None => None,
    };
    let have = stored.as_ref().map(|s| s.2.as_slice());
    if let Some((user, sealed, _, _)) = stored.clone()
        && !stale(&caller, have)
    {
        let key = String::from_utf8(crypto::decrypt(state, &sealed).await?).unwrap_or_default();
        return Ok(Session {
            person: caller.person,
            user,
            frappe: Frappe::new(&engine::base_url(&engine), &key)?,
            engine,
        });
    }
    provision(state, &caller, engine, have).await
}

/// Issues the caller's key through the bridge and stores it.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn provision(
    state: &AppState,
    caller: &Caller,
    engine: Engine,
    stored: Option<&[String]>,
) -> ErpResult<Session> {
    let email = match &caller.email {
        Some(email) => email.clone(),
        None => state.membership(caller.person).await?.email,
    };
    if email.is_empty() {
        return Err(ErpError::Core(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "erp_needs_email",
            message: "the person has no email address, which the ERP needs".to_owned(),
            hint: "An admin adds an email address to the person.",
        }));
    }
    let permissions = merged(caller, stored);
    let name = omz_notify::name_of(state, caller.person).await;
    let service = engine::service(state, &engine).await?;
    let answer = service
        .call(
            "omz_bridge.api.provision",
            &json!({"email": email, "full_name": name, "permissions": permissions}),
        )
        .await?;
    let made: Provisioned = serde_json::from_value(answer)?;
    let key = format!("{}:{}", made.api_key, made.api_secret);
    let sealed = crypto::encrypt(state, key.as_bytes()).await?;
    sqlx::query(
        "INSERT INTO omz.erp_keys (person_id, erp_user, key_encrypted, permissions, roles) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (person_id) DO UPDATE SET erp_user = EXCLUDED.erp_user, \
         key_encrypted = EXCLUDED.key_encrypted, permissions = EXCLUDED.permissions, \
         roles = EXCLUDED.roles, updated_at = now()",
    )
    .bind(caller.person)
    .bind(&made.user)
    .bind(&sealed)
    .bind(&permissions)
    .bind(&made.roles)
    .execute(state.db()?.pool())
    .await?;
    Ok(Session {
        person: caller.person,
        user: made.user,
        frappe: Frappe::new(&engine::base_url(&engine), &key)?,
        engine,
    })
}

/// Forgets the stored key of `person`, so the next call issues a new one.
pub(crate) async fn forget(state: &AppState, person: Uuid) -> ErpResult<Option<String>> {
    let user: Option<String> =
        sqlx::query_scalar("DELETE FROM omz.erp_keys WHERE person_id = $1 RETURNING erp_user")
            .bind(person)
            .fetch_optional(state.db()?.pool())
            .await?;
    Ok(user)
}

/// Runs `call` with the caller's session; a key the ERP refuses is issued again once.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn with_session<T, F, Fut>(
    state: &AppState,
    actor: &Actor,
    call: F,
) -> ErpResult<T>
where
    F: Fn(Session) -> Fut,
    Fut: Future<Output = ErpResult<T>>,
{
    let session = session(state, actor).await?;
    let person = session.person;
    match call(session).await {
        Err(ErpError::Core(Error::Domain {
            code: "erp_key_refused",
            ..
        })) => {
            forget(state, person).await?;
            call(session_again(state, actor).await?).await
        }
        other => other,
    }
}

#[cfg_attr(test, mutants::skip)]
async fn session_again(state: &AppState, actor: &Actor) -> ErpResult<Session> {
    session(state, actor).await
}

#[cfg(test)]
mod tests {
    use omz_core::{Actor, Error};
    use uuid::Uuid;

    use super::{Caller, caller, merged, relevant, stale};
    use crate::model::ErpError;

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn only_erp_permissions_and_admin_matter() {
        let roles = strings(&[
            "member",
            "erp:write",
            "chat:read",
            "erp:read",
            "erp:write",
            "admin",
        ]);
        assert_eq!(
            relevant(&roles),
            strings(&["admin", "erp:read", "erp:write"])
        );
        assert_eq!(relevant(&strings(&["member"])), Vec::<String>::new());
    }

    #[test]
    fn callers_are_people() {
        let id = Uuid::now_v7();
        let user = caller(&Actor::User {
            id,
            email: "ada@example.com".to_owned(),
            roles: strings(&["erp:read"]),
        })
        .unwrap();
        assert_eq!(user.person, id);
        assert_eq!(user.email.as_deref(), Some("ada@example.com"));
        assert!(user.complete);
        let key = caller(&Actor::ApiKey {
            key_id: Uuid::now_v7(),
            owner: id,
            scopes: strings(&["erp:approve", "people:read"]),
        })
        .unwrap();
        assert_eq!(key.person, id);
        assert_eq!(key.email, None);
        assert_eq!(key.permissions, strings(&["erp:approve"]));
        assert!(!key.complete);
        assert!(matches!(
            caller(&Actor::Anonymous),
            Err(ErpError::Core(Error::Unauthorized))
        ));
        for actor in [Actor::LocalRoot, Actor::Setup] {
            assert!(matches!(
                caller(&actor),
                Err(ErpError::Core(Error::Domain {
                    code: "erp_needs_person",
                    ..
                }))
            ));
        }
    }

    fn who(permissions: &[&str]) -> Caller {
        Caller {
            person: Uuid::nil(),
            email: None,
            permissions: strings(permissions),
            complete: true,
        }
    }

    fn scoped(permissions: &[&str]) -> Caller {
        Caller {
            complete: false,
            ..who(permissions)
        }
    }

    #[test]
    fn keys_are_issued_again_when_permissions_change() {
        let stored = strings(&["erp:read", "erp:write"]);
        assert!(stale(&who(&["erp:read"]), None));
        assert!(!stale(&who(&["erp:read", "erp:write"]), Some(&stored)));
        assert!(stale(&who(&["erp:read"]), Some(&stored)));
        assert!(!stale(&scoped(&["erp:read"]), Some(&stored)));
        assert!(stale(&scoped(&["erp:approve"]), Some(&stored)));
        assert!(stale(&scoped(&["erp:read"]), None));
    }

    #[test]
    fn api_keys_add_to_what_is_stored() {
        let stored = strings(&["erp:read", "erp:write"]);
        assert_eq!(
            merged(&who(&["erp:read"]), Some(&stored)),
            strings(&["erp:read"])
        );
        assert_eq!(
            merged(&scoped(&["erp:approve"]), Some(&stored)),
            strings(&["erp:approve", "erp:read", "erp:write"])
        );
        assert_eq!(
            merged(&scoped(&["erp:read", "erp:read"]), None),
            strings(&["erp:read"])
        );
    }
}
