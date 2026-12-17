//! Taking people out of Passwords: their vault account, their place in `Shared` and their admin role there.
//!
//! Vaultwarden's admin API deletes accounts and changes a member's role, but it cannot take a member out of an
//! organization; only an organization admin's own client can. So `passwords.shared_remove` does in the vault's
//! tables (schema `vault` of the server's database, which Vaultwarden shares) what Vaultwarden's own removal
//! does: the member's collection and group rows go, then the membership, and the account's revision date moves
//! so its apps sync.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::json;
use sqlx::{Postgres, Transaction};

use crate::admin::{Account, SHARED_ORG, VaultAdmin, VaultOrg, VaultUser};
use crate::api::{Members, members_of};

/// Vaultwarden's membership type for an organization owner.
const ORG_OWNER: i64 = 0;
/// Vaultwarden's membership type for a plain member.
const ORG_USER: i64 = 2;
const ADMIN: &str = "passwords:admin";

/// What keeps `Shared` managed once `user` stops managing it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Handover {
    /// `user` does not manage Shared, or someone else owns it too.
    Nothing,
    /// `user` is the only owner: this other admin becomes an owner first, since Vaultwarden keeps one.
    Owner(String),
}

/// Refuses to take away the last admin of Shared, and names who must become its owner first.
pub(crate) fn handover(users: &[VaultUser], user: &VaultUser) -> Result<Handover> {
    let Some(org) = user.shared_org().filter(|org| org.manages()) else {
        return Ok(Handover::Nothing);
    };
    let others: Vec<(&VaultUser, &VaultOrg)> = users
        .iter()
        .filter(|other| other.id != user.id && other.account() == Account::Registered)
        .filter_map(|other| Some((other, other.shared_org().filter(|o| o.manages())?)))
        .collect();
    let Some((heir, _)) = others.first() else {
        return Err(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "last_shared_admin",
            message: format!("{} is the last admin of the Shared vault", user.email),
            hint: "Make someone else an admin of Shared first: a person with passwords:admin who is in Shared becomes one when they open Passwords.",
        });
    };
    let owned_by_others = others.iter().any(|(_, o)| o.role == Some(ORG_OWNER));
    if org.role == Some(ORG_OWNER) && !owned_by_others {
        return Ok(Handover::Owner(heir.id.clone()));
    }
    Ok(Handover::Nothing)
}

/// The account with Vaultwarden id `id`.
fn account<'u>(users: &'u [VaultUser], id: &str) -> Result<&'u VaultUser> {
    users
        .iter()
        .find(|user| user.id == id)
        .ok_or(Error::NotFound {
            what: "vault account",
        })
}

async fn hand_over(admin: &VaultAdmin<'_>, user: &VaultUser, handover: Handover) -> Result<()> {
    if let (Handover::Owner(heir), Some(org)) = (handover, user.shared_org()) {
        admin.set_org_role(&heir, &org.id, ORG_OWNER).await?;
    }
    Ok(())
}

async fn note(
    conn: &mut Transaction<'_, Postgres>,
    actor: &Actor,
    action: &str,
    user: &VaultUser,
) -> Result<()> {
    audit::record(
        &mut **conn,
        actor,
        action,
        &format!("passwords:{}", user.email.to_lowercase()),
        &json!({"vault_user": user.id}),
    )
    .await
    .map(drop)
}

#[utoipa::path(
    delete,
    path = "/api/v1/passwords/members/{id}",
    operation_id = "passwords.unenroll",
    tag = "passwords",
    summary = "Delete a person's vault account and every item in their personal vault; they can enroll again (admin)",
    params(("id" = String, Path, description = "The vault account's id, from passwords.members")),
    responses(
        (status = 200, description = "The vault accounts left", body = Members),
        (status = 404, description = "No such vault account"),
        (status = 409, description = "last_shared_admin: they are the last admin of the Shared vault"),
    )
)]
pub(crate) async fn unenroll(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<Members>> {
    actor.require(ADMIN)?;
    let admin = VaultAdmin::new(&state)?;
    let users = admin.users().await?;
    let user = account(&users, &id)?;
    hand_over(&admin, user, handover(&users, user)?).await?;
    admin.delete_user(&user.id).await?;
    let mut tx = state.db()?.pool().begin().await?;
    note(&mut tx, &actor, "passwords.unenroll", user).await?;
    tx.commit().await?;
    Ok(Json(members_of(&admin.users().await?)))
}

#[utoipa::path(
    delete,
    path = "/api/v1/passwords/members/{id}/shared",
    operation_id = "passwords.shared_remove",
    tag = "passwords",
    summary = "Take a person out of the Shared vault, invited or confirmed; their own vault stays (admin)",
    params(("id" = String, Path, description = "The vault account's id, from passwords.members")),
    responses(
        (status = 200, description = "The vault accounts after the change", body = Members),
        (status = 404, description = "No such vault account"),
        (status = 409, description = "not_in_shared: they are not in Shared; last_shared_admin: they are its last admin"),
    )
)]
pub(crate) async fn shared_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<Members>> {
    actor.require(ADMIN)?;
    let admin = VaultAdmin::new(&state)?;
    let users = admin.users().await?;
    let user = account(&users, &id)?;
    let handover = handover(&users, user)?;
    let pool = state.db()?.pool();
    let mut tx = pool.begin().await?;
    if !leave_shared(&mut tx, &user.id).await? {
        return Err(not_in_shared(user));
    }
    note(&mut tx, &actor, "passwords.shared_remove", user).await?;
    hand_over(&admin, user, handover).await?;
    tx.commit().await?;
    Ok(Json(members_of(&admin.users().await?)))
}

#[utoipa::path(
    delete,
    path = "/api/v1/passwords/members/{id}/shared-admin",
    operation_id = "passwords.shared_admin_remove",
    tag = "passwords",
    summary = "Make an admin of the Shared vault a plain member again (admin)",
    params(("id" = String, Path, description = "The vault account's id, from passwords.members")),
    responses(
        (status = 200, description = "The vault accounts after the change", body = Members),
        (status = 404, description = "No such vault account"),
        (status = 409, description = "not_shared_admin: they do not manage Shared; last_shared_admin: they are its last admin"),
    )
)]
pub(crate) async fn shared_admin_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<Members>> {
    actor.require(ADMIN)?;
    let admin = VaultAdmin::new(&state)?;
    let users = admin.users().await?;
    let user = account(&users, &id)?;
    let Some(org) = user.shared_org().filter(|org| org.manages()) else {
        return Err(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "not_shared_admin",
            message: format!("{} is not an admin of the Shared vault", user.email),
            hint: "passwords.members shows who manages Shared.",
        });
    };
    hand_over(&admin, user, handover(&users, user)?).await?;
    admin.set_org_role(&user.id, &org.id, ORG_USER).await?;
    let mut tx = state.db()?.pool().begin().await?;
    note(&mut tx, &actor, "passwords.shared_admin_remove", user).await?;
    tx.commit().await?;
    Ok(Json(members_of(&admin.users().await?)))
}

fn not_in_shared(user: &VaultUser) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "not_in_shared",
        message: format!("{} is not in the Shared vault", user.email),
        hint: "passwords.members shows who is in Shared.",
    }
}

/// Removes `user`'s membership of `Shared`, as Vaultwarden does; false when there was none.
async fn leave_shared(tx: &mut Transaction<'_, Postgres>, user: &str) -> Result<bool> {
    let memberships: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.uuid, m.org_uuid FROM vault.users_organizations m \
         JOIN vault.organizations o ON o.uuid = m.org_uuid \
         WHERE m.user_uuid = $1 AND o.name = $2",
    )
    .bind(user)
    .bind(SHARED_ORG)
    .fetch_all(&mut **tx)
    .await?;
    for (membership, org) in &memberships {
        sqlx::query(
            "DELETE FROM vault.users_collections WHERE user_uuid = $1 \
             AND collection_uuid IN (SELECT uuid FROM vault.collections WHERE org_uuid = $2)",
        )
        .bind(user)
        .bind(org)
        .execute(&mut **tx)
        .await?;
        sqlx::query("DELETE FROM vault.groups_users WHERE users_organizations_uuid = $1")
            .bind(membership)
            .execute(&mut **tx)
            .await?;
        sqlx::query("DELETE FROM vault.users_organizations WHERE uuid = $1")
            .bind(membership)
            .execute(&mut **tx)
            .await?;
    }
    if memberships.is_empty() {
        return Ok(false);
    }
    sqlx::query("UPDATE vault.users SET updated_at = now() AT TIME ZONE 'UTC' WHERE uuid = $1")
        .bind(user)
        .execute(&mut **tx)
        .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{Handover, handover};
    use crate::admin::VaultUser;

    fn user(id: &str, status: i32, role: Option<i64>) -> VaultUser {
        let orgs: Vec<Value> = role
            .map(|role| json!({"id": "org", "name": "Shared", "type": role}))
            .into_iter()
            .collect();
        serde_json::from_value(json!({"id": id, "email": format!("{id}@example.com"), "_status": status, "organizations": orgs}))
            .unwrap()
    }

    fn code(result: omz_core::Result<Handover>) -> String {
        result.unwrap_err().body().error.code
    }

    #[test]
    fn shared_keeps_an_admin_and_an_owner() {
        let owner = user("o", 0, Some(0));
        let admin = user("a", 0, Some(1));
        let member = user("m", 0, Some(2));
        let outsider = user("x", 0, None);
        let all = [
            owner.clone(),
            admin.clone(),
            member.clone(),
            outsider.clone(),
        ];
        assert_eq!(handover(&all, &member).unwrap(), Handover::Nothing);
        assert_eq!(handover(&all, &outsider).unwrap(), Handover::Nothing);
        assert_eq!(handover(&all, &admin).unwrap(), Handover::Nothing);
        assert_eq!(
            handover(&all, &owner).unwrap(),
            Handover::Owner("a".to_owned())
        );
        let two_owners = [owner.clone(), user("p", 0, Some(0))];
        assert_eq!(handover(&two_owners, &owner).unwrap(), Handover::Nothing);
        let alone = [owner.clone(), member.clone()];
        assert_eq!(code(handover(&alone, &owner)), "last_shared_admin");
        let disabled_admin = [admin.clone(), user("d", 2, Some(1)), member];
        assert_eq!(code(handover(&disabled_admin, &admin)), "last_shared_admin");
    }

    mod pg {
        use std::env;
        use std::str::FromStr;
        use std::sync::{Arc, Mutex};

        use axum::body::{Body, to_bytes};
        use axum::extract::{Path, State};
        use axum::http::{Request, StatusCode};
        use axum::response::IntoResponse;
        use axum::routing::{get, post};
        use axum::{Json, Router};
        use omz_core::auth::setup_authenticator;
        use omz_core::config::{Secret, Service};
        use omz_core::{Actor, AppState, Config, Db};
        use serde_json::{Value, json};
        use sqlx::postgres::{PgConnectOptions, PgPool};
        use sqlx::{AssertSqlSafe, ConnectOptions};
        use tokio::net::TcpListener;
        use tower::ServiceExt;
        use uuid::Uuid;

        type Users = Arc<Mutex<Vec<Value>>>;

        const VAULT_SCHEMA: &str = "CREATE SCHEMA vault; \
            CREATE TABLE vault.users (uuid text PRIMARY KEY, email text NOT NULL, updated_at timestamp NOT NULL DEFAULT '2000-01-01'); \
            CREATE TABLE vault.organizations (uuid text PRIMARY KEY, name text NOT NULL); \
            CREATE TABLE vault.collections (uuid text PRIMARY KEY, org_uuid text NOT NULL, name text NOT NULL); \
            CREATE TABLE vault.users_organizations (uuid text PRIMARY KEY, user_uuid text NOT NULL, org_uuid text NOT NULL, atype integer NOT NULL, status integer NOT NULL); \
            CREATE TABLE vault.users_collections (user_uuid text NOT NULL, collection_uuid text NOT NULL); \
            CREATE TABLE vault.groups_users (groups_uuid text NOT NULL, users_organizations_uuid text NOT NULL); \
            INSERT INTO vault.organizations VALUES ('org', 'Shared'), ('other', 'Other'); \
            INSERT INTO vault.collections VALUES ('c1', 'org', 'All'), ('c2', 'other', 'Theirs'); \
            INSERT INTO vault.users (uuid, email) VALUES ('o', 'o@example.com'), ('a', 'a@example.com'), ('m', 'm@example.com'), ('w', 'w@example.com'); \
            INSERT INTO vault.users_organizations VALUES ('mo', 'o', 'org', 0, 2), ('ma', 'a', 'org', 1, 2), ('mm', 'm', 'org', 2, 2), \
              ('mw', 'w', 'org', 2, 1), ('mm2', 'm', 'other', 2, 2); \
            INSERT INTO vault.users_collections VALUES ('m', 'c1'), ('m', 'c2'), ('a', 'c1'); \
            INSERT INTO vault.groups_users VALUES ('g', 'mm'), ('g', 'ma');";

        fn vault_user(id: &str, status: i32, role: Option<i64>) -> Value {
            let orgs: Vec<Value> = role
                .map(|role| json!({"id": "org", "name": "Shared", "type": role}))
                .into_iter()
                .collect();
            json!({"id": id, "email": format!("{id}@example.com"), "name": id, "_status": status, "organizations": orgs})
        }

        async fn org_type(State(users): State<Users>, Json(body): Json<Value>) -> StatusCode {
            let role: i64 = body["user_type"].as_str().unwrap().parse().unwrap();
            for user in users.lock().unwrap().iter_mut() {
                if user["id"] == body["user_uuid"] {
                    user["organizations"][0]["type"] = json!(role);
                }
            }
            StatusCode::OK
        }

        async fn remove(State(users): State<Users>, Path(id): Path<String>) -> StatusCode {
            users
                .lock()
                .unwrap()
                .retain(|user| user["id"] != id.as_str());
            StatusCode::OK
        }

        struct Fixture {
            app: Router,
            state: AppState,
            users: Users,
            admin: PgPool,
            name: String,
        }

        async fn fixture() -> Option<Fixture> {
            let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
            let users: Users = Arc::new(Mutex::new(vec![
                vault_user("o", 0, Some(0)),
                vault_user("a", 0, Some(1)),
                vault_user("m", 0, Some(2)),
                vault_user("w", 0, None),
                vault_user("x", 0, None),
            ]));
            let vault =
                Router::new()
                    .route(
                        "/vault/admin",
                        post(|| async {
                            ([("set-cookie", "VW_ADMIN=s1; Path=/vault/admin")], "ok")
                                .into_response()
                        }),
                    )
                    .route(
                        "/vault/admin/users",
                        get(|State(users): State<Users>| async move {
                            Json(users.lock().unwrap().clone())
                        }),
                    )
                    .route("/vault/admin/users/org_type", post(org_type))
                    .route("/vault/admin/users/{id}/delete", post(remove))
                    .with_state(Arc::clone(&users));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(listener, vault).await.unwrap() });
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_vault_members_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
            url.set_path(&name);
            let config = Config {
                vault: Service {
                    url: Some(format!("http://{address}/vault")),
                    admin_user: None,
                    admin_password: Some(Secret::new("token")),
                },
                ..Config::default()
            };
            let state = AppState::new(config, vec![crate::spec()], setup_authenticator).unwrap();
            state
                .attach_db(Db::connect(url.as_str()).await.unwrap())
                .await
                .unwrap();
            sqlx::raw_sql(VAULT_SCHEMA)
                .execute(state.db().unwrap().pool())
                .await
                .unwrap();
            let app = (crate::spec().routes)(state.clone());
            Some(Fixture {
                app,
                state,
                users,
                admin,
                name,
            })
        }

        impl Fixture {
            async fn call(&self, path: &str, roles: &[&str]) -> (StatusCode, Value) {
                let mut request = Request::delete(path).body(Body::empty()).unwrap();
                request.extensions_mut().insert(Actor::User {
                    id: Uuid::nil(),
                    email: "boss@example.com".into(),
                    roles: roles.iter().map(|r| (*r).to_owned()).collect(),
                });
                let response = self.app.clone().oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
                (
                    status,
                    serde_json::from_slice(&bytes).unwrap_or(Value::Null),
                )
            }

            async fn rows(&self, sql: &str) -> Vec<String> {
                sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
                    .fetch_all(self.state.db().unwrap().pool())
                    .await
                    .unwrap()
            }

            async fn audit(&self) -> Vec<String> {
                self.rows("SELECT action || ' ' || target FROM omz.audit_log ORDER BY id")
                    .await
            }

            fn roles(&self) -> Vec<(String, Option<i64>)> {
                self.users
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|u| {
                        (
                            u["id"].as_str().unwrap().to_owned(),
                            u["organizations"][0]["type"].as_i64(),
                        )
                    })
                    .collect()
            }

            async fn drop(self) {
                drop(self.app);
                drop(self.state);
                sqlx::query(AssertSqlSafe(format!(
                    "DROP DATABASE {} WITH (FORCE)",
                    self.name
                )))
                .execute(&self.admin)
                .await
                .unwrap();
            }
        }

        const ADMIN: &[&str] = &["passwords:admin"];

        #[tokio::test]
        async fn a_member_leaves_shared_and_keeps_the_rest() {
            let Some(fx) = fixture().await else { return };
            let path = "/api/v1/passwords/members/m/shared";
            let (status, _) = fx.call(path, &["passwords:write"]).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let (status, body) = fx.call(path, ADMIN).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                fx.rows("SELECT uuid FROM vault.users_organizations ORDER BY uuid")
                    .await,
                ["ma", "mm2", "mo", "mw"]
            );
            assert_eq!(
                fx.rows("SELECT user_uuid || ' ' || collection_uuid FROM vault.users_collections ORDER BY 1").await,
                ["a c1", "m c2"]
            );
            assert_eq!(
                fx.rows("SELECT users_organizations_uuid FROM vault.groups_users")
                    .await,
                ["ma"]
            );
            assert_eq!(
                fx.rows("SELECT uuid FROM vault.users WHERE updated_at > '2001-01-01'")
                    .await,
                ["m"]
            );
            let (status, body) = fx.call(path, ADMIN).await;
            assert_eq!(
                (status, body["error"]["code"].as_str()),
                (StatusCode::CONFLICT, Some("not_in_shared"))
            );
            let (status, _) = fx.call("/api/v1/passwords/members/w/shared", ADMIN).await;
            assert_eq!(
                status,
                StatusCode::OK,
                "someone still waiting is let go too"
            );
            let (status, _) = fx
                .call("/api/v1/passwords/members/nobody/shared", ADMIN)
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(
                fx.audit().await,
                [
                    "passwords.shared_remove passwords:m@example.com",
                    "passwords.shared_remove passwords:w@example.com"
                ]
            );
            fx.drop().await;
        }

        #[tokio::test]
        async fn shared_never_loses_its_last_admin() {
            let Some(fx) = fixture().await else { return };
            let (status, body) = fx
                .call("/api/v1/passwords/members/m/shared-admin", ADMIN)
                .await;
            assert_eq!(
                (status, body["error"]["code"].as_str()),
                (StatusCode::CONFLICT, Some("not_shared_admin"))
            );
            let (status, body) = fx
                .call("/api/v1/passwords/members/o/shared-admin", ADMIN)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                fx.roles()[..3],
                [
                    ("o".to_owned(), Some(2)),
                    ("a".to_owned(), Some(0)),
                    ("m".to_owned(), Some(2))
                ],
                "the other admin owns Shared before the owner steps down"
            );
            let admins: Vec<&Value> = body["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["shared_admin"] == true)
                .collect();
            assert_eq!(admins.len(), 1);
            for path in [
                "/api/v1/passwords/members/a/shared-admin",
                "/api/v1/passwords/members/a/shared",
                "/api/v1/passwords/members/a",
            ] {
                let (status, body) = fx.call(path, ADMIN).await;
                assert_eq!(
                    (status, body["error"]["code"].as_str()),
                    (StatusCode::CONFLICT, Some("last_shared_admin")),
                    "{path}"
                );
            }
            assert_eq!(
                fx.audit().await,
                ["passwords.shared_admin_remove passwords:o@example.com"]
            );
            fx.drop().await;
        }

        #[tokio::test]
        async fn an_unenrolled_account_is_gone() {
            let Some(fx) = fixture().await else { return };
            let (status, _) = fx
                .call("/api/v1/passwords/members/x", &["passwords:write"])
                .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let (status, body) = fx.call("/api/v1/passwords/members/x", ADMIN).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let left: Vec<&str> = body["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["id"].as_str().unwrap())
                .collect();
            assert_eq!(left, ["a", "m", "o", "w"]);
            let (status, _) = fx.call("/api/v1/passwords/members/o", ADMIN).await;
            assert_eq!(
                status,
                StatusCode::OK,
                "the owner goes once another admin owns Shared"
            );
            assert_eq!(fx.roles()[0], ("a".to_owned(), Some(0)));
            let (status, _) = fx.call("/api/v1/passwords/members/x", ADMIN).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(
                fx.audit().await,
                [
                    "passwords.unenroll passwords:x@example.com",
                    "passwords.unenroll passwords:o@example.com"
                ]
            );
            fx.drop().await;
        }
    }
}
