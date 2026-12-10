//! Notifications the Passwords module sends about the Shared vault.

use axum::http::Method;
use omz_core::{Actor, AppState};
use omz_notify::{Kind, Notification, name_of, person_by_email, send};
use serde_json::json;
use tracing::warn;
use uuid::Uuid;

use crate::admin::{VaultAdmin, VaultOrg, VaultUser};

/// A proxied request that someone may want to hear about once Vaultwarden accepts it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Notice {
    Quiet,
    /// Someone finished setting up their vault account and now waits for Shared.
    Registered,
    /// An admin confirmed members of an organization.
    Confirmed,
}

impl Notice {
    pub(crate) fn of(method: &Method, path: &str) -> Self {
        let registered = path == "/vault/identity/accounts/register/finish"
            || path == "/vault/api/accounts/register";
        let confirmed = path.starts_with("/vault/api/organizations/") && path.ends_with("/confirm");
        match (method == Method::POST, registered, confirmed) {
            (true, true, _) => Self::Registered,
            (true, _, true) => Self::Confirmed,
            _ => Self::Quiet,
        }
    }
}

async fn users(state: &AppState) -> Vec<VaultUser> {
    let listed = match VaultAdmin::new(state) {
        Ok(admin) => admin.users().await,
        Err(error) => Err(error),
    };
    listed.unwrap_or_else(|error| {
        warn!(%error, "cannot list vault accounts for a notification");
        Vec::new()
    })
}

/// The emails already in Shared, read before a confirm so the newly confirmed stand out after it.
pub(crate) async fn before(state: &AppState, notice: Notice) -> Vec<String> {
    if notice != Notice::Confirmed {
        return Vec::new();
    }
    in_shared(&users(state).await)
}

fn in_shared(users: &[VaultUser]) -> Vec<String> {
    users
        .iter()
        .filter(|user| user.shared_org().is_some())
        .map(|user| user.email.to_lowercase())
        .collect()
}

/// Sends what `notice` calls for, after Vaultwarden accepted the request.
pub(crate) async fn after(state: &AppState, actor: &Actor, notice: Notice, before: &[String]) {
    let Some(by) = actor.person() else {
        return;
    };
    match notice {
        Notice::Quiet => {}
        Notice::Registered => waiting(state, actor, by).await,
        Notice::Confirmed => admitted(state, by, before).await,
    }
}

/// Tells every manager of Shared that the newly registered person waits to be let in.
async fn waiting(state: &AppState, actor: &Actor, by: Uuid) {
    let Actor::User { email, .. } = actor else {
        return;
    };
    let who = name_of(state, by).await;
    for manager in users(state).await {
        let manages = manager.shared_org().is_some_and(VaultOrg::manages);
        if !manages || manager.is(email) {
            continue;
        }
        let Some(person) = person_by_email(state, &manager.email).await else {
            continue;
        };
        let notification = Notification {
            actor: Some(by),
            data: json!({"email": email}),
            ..Notification::new(
                Kind::PasswordsWaiting,
                format!("{who} is waiting for Shared access"),
                "Open Passwords to let them into the Shared vault.",
                "/passwords",
            )
        };
        send(state, person, notification).await;
    }
}

/// Tells each person who just got into Shared that they can open it now.
async fn admitted(state: &AppState, by: Uuid, before: &[String]) {
    let who = name_of(state, by).await;
    for email in in_shared(&users(state).await) {
        if before.contains(&email) {
            continue;
        }
        let Some(person) = person_by_email(state, &email).await else {
            continue;
        };
        let notification = Notification {
            actor: Some(by),
            ..Notification::new(
                Kind::PasswordsShared,
                "You have Shared access",
                format!("{who} let you into the Shared vault."),
                "/passwords",
            )
        };
        send(state, person, notification).await;
    }
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;
    use std::sync::{Arc, Mutex};

    use axum::extract::State;
    use axum::http::Method;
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
    use uuid::Uuid;

    use super::{Notice, after, before};

    #[test]
    fn only_finished_registrations_and_confirms_are_noticed() {
        let cases = [
            (
                Method::POST,
                "/vault/identity/accounts/register/finish",
                Notice::Registered,
            ),
            (
                Method::POST,
                "/vault/api/accounts/register",
                Notice::Registered,
            ),
            (
                Method::POST,
                "/vault/identity/accounts/register/send-verification-email",
                Notice::Quiet,
            ),
            (
                Method::POST,
                "/vault/api/organizations/o1/users/m1/confirm",
                Notice::Confirmed,
            ),
            (
                Method::POST,
                "/vault/api/organizations/o1/users/confirm",
                Notice::Confirmed,
            ),
            (
                Method::GET,
                "/vault/api/organizations/o1/users/m1/confirm",
                Notice::Quiet,
            ),
            (Method::GET, "/vault/api/accounts/register", Notice::Quiet),
            (
                Method::POST,
                "/vault/api/organizations/o1/users/invite",
                Notice::Quiet,
            ),
            (Method::POST, "/vault/api/ciphers/confirm", Notice::Quiet),
        ];
        for (method, path, expected) in cases {
            assert_eq!(Notice::of(&method, path), expected, "{method} {path}");
        }
    }

    type Users = Arc<Mutex<Vec<Value>>>;

    fn account(email: &str, shared_role: Option<i64>) -> Value {
        let orgs: Vec<Value> = shared_role
            .map(|role| json!({"id": "org", "name": "Shared", "type": role}))
            .into_iter()
            .collect();
        json!({"id": email, "email": email, "name": email, "_status": 0, "organizations": orgs})
    }

    struct Fixture {
        state: AppState,
        users: Users,
        admin: PgPool,
        name: String,
    }

    async fn fixture(users: Vec<Value>) -> Option<Fixture> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let users: Users = Arc::new(Mutex::new(users));
        let listed = Arc::clone(&users);
        let vault = Router::new()
            .route(
                "/vault/admin",
                post(|| async {
                    ([("set-cookie", "VW_ADMIN=s1; Path=/vault/admin")], "ok").into_response()
                }),
            )
            .route(
                "/vault/admin/users",
                get(
                    |State(users): State<Users>| async move { Json(users.lock().unwrap().clone()) },
                ),
            )
            .with_state(listed);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, vault).await.unwrap() });
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_vault_notice_{}", Uuid::now_v7().simple());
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
        let state = AppState::new(
            config,
            vec![crate::spec(), omz_notify::spec()],
            setup_authenticator,
        )
        .unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        sqlx::query("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)")
            .execute(state.db().unwrap().pool())
            .await
            .unwrap();
        Some(Fixture {
            state,
            users,
            admin,
            name,
        })
    }

    impl Fixture {
        async fn person(&self, email: &str, name: &str) -> Uuid {
            let id = Uuid::now_v7();
            sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(email)
                .bind(name)
                .execute(self.state.db().unwrap().pool())
                .await
                .unwrap();
            id
        }

        /// Who caused each notification so far, and its `data`.
        async fn sources(&self) -> Vec<(Option<Uuid>, Value)> {
            sqlx::query_as("SELECT actor_id, data FROM omz.notify_inbox ORDER BY id")
                .fetch_all(self.state.db().unwrap().pool())
                .await
                .unwrap()
        }

        async fn inbox(&self) -> Vec<(Uuid, String, String, String)> {
            sqlx::query_as("SELECT person_id, kind, title, body FROM omz.notify_inbox ORDER BY id")
                .fetch_all(self.state.db().unwrap().pool())
                .await
                .unwrap()
        }

        async fn drop(self) {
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

    fn user(id: Uuid, email: &str) -> Actor {
        Actor::User {
            id,
            email: email.into(),
            roles: vec!["passwords:write".into()],
        }
    }

    #[tokio::test]
    async fn managers_of_shared_hear_who_is_waiting() {
        let accounts = vec![
            account("ada@example.com", Some(0)),
            account("carl@example.com", Some(2)),
            account("ola@example.com", Some(1)),
            account("Mara@example.com", None),
        ];
        let Some(fx) = fixture(accounts).await else {
            return;
        };
        let ada = fx.person("ada@example.com", "Ada").await;
        fx.person("carl@example.com", "Carl").await;
        let mara = fx.person("mara@example.com", "Mara Okafor").await;
        after(
            &fx.state,
            &user(mara, "mara@example.com"),
            Notice::Registered,
            &[],
        )
        .await;
        let waiting = (
            "passwords.waiting".to_owned(),
            "Mara Okafor is waiting for Shared access".to_owned(),
        );
        let rows: Vec<(Uuid, String, String)> = fx
            .inbox()
            .await
            .into_iter()
            .map(|r| (r.0, r.1, r.2))
            .collect();
        assert_eq!(rows, [(ada, waiting.0, waiting.1)]);
        after(
            &fx.state,
            &user(ada, "ada@example.com"),
            Notice::Registered,
            &[],
        )
        .await;
        after(&fx.state, &user(ada, "ada@example.com"), Notice::Quiet, &[]).await;
        after(&fx.state, &Actor::Setup, Notice::Registered, &[]).await;
        assert_eq!(fx.inbox().await.len(), 1);
        let email = json!({"email": "mara@example.com"});
        assert_eq!(fx.sources().await, [(Some(mara), email)]);
        fx.drop().await;
    }

    #[tokio::test]
    async fn people_let_into_shared_hear_they_can_open_it() {
        let Some(fx) = fixture(vec![
            account("ada@example.com", Some(0)),
            account("mara@example.com", None),
        ])
        .await
        else {
            return;
        };
        let ada = fx.person("ada@example.com", "Ada").await;
        let mara = fx.person("mara@example.com", "Mara Okafor").await;
        assert_eq!(before(&fx.state, Notice::Quiet).await, Vec::<String>::new());
        let earlier = before(&fx.state, Notice::Confirmed).await;
        assert_eq!(earlier, ["ada@example.com"]);
        fx.users.lock().unwrap()[1] = account("MARA@example.com", Some(2));
        fx.users
            .lock()
            .unwrap()
            .push(account("ghost@example.com", Some(2)));
        after(
            &fx.state,
            &user(ada, "ada@example.com"),
            Notice::Confirmed,
            &earlier,
        )
        .await;
        let shared = (
            mara,
            "passwords.shared".to_owned(),
            "You have Shared access".to_owned(),
            "Ada let you into the Shared vault.".to_owned(),
        );
        assert_eq!(fx.inbox().await, [shared]);
        assert_eq!(fx.sources().await, [(Some(ada), json!({}))]);
        fx.drop().await;
    }
}
