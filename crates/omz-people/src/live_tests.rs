//! Invite links and secondary emails against a real Keycloak, through the server's own routes.
//! Runs when `OMZ_TEST_KEYCLOAK_URL` (such as `http://127.0.0.1:8180/kc`), `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
//! `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set. It makes the realm
//! `dev-people-<pid>` (`dev-people-delete-<pid>` for deletion) and a database of its own, and removes both
//! at the end.

#[cfg(test)]
mod tests {
    use std::env;
    use std::process;
    use std::str::FromStr;

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::extract::{Request, State};
    use axum::http::{Method, StatusCode};
    use axum::middleware::{Next, from_fn_with_state};
    use axum::response::{IntoResponse, Response};
    use omz_core::config::{Config, Secret, Service};
    use omz_core::{AppState, Db, settings};
    use omz_identity::kc::{Keycloak, REALM_SETTING};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::model::{NewPerson, PasswordKind};

    const PUBLIC: &str = "https://work.example.com";
    const ADMIN_PASSWORD: &str = "correct horse battery staple";
    const LIN_PASSWORD: &str = "a fresh password 42";

    fn realm(kind: &str) -> String {
        format!("dev-people{kind}-{}", process::id())
    }

    fn config() -> Option<Config> {
        Some(Config {
            keycloak: Service {
                url: Some(env::var("OMZ_TEST_KEYCLOAK_URL").ok()?),
                admin_user: Some(env::var("OMZ_TEST_KEYCLOAK_ADMIN_USER").ok()?),
                admin_password: Some(Secret::new(
                    env::var("OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD").ok()?,
                )),
            },
            ..Config::default()
        })
    }

    struct Database {
        admin: PgPool,
        name: String,
        url: String,
    }

    impl Database {
        async fn create() -> Option<Self> {
            let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_tp_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
            url.set_path(&name);
            Some(Self {
                admin,
                name,
                url: url.to_string(),
            })
        }

        async fn drop(self) {
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    async fn drop_realm(state: &AppState) {
        let kc = Keycloak::new(state).await;
        let Ok(kc) = kc else { return };
        let url = kc.url(&[]).unwrap();
        drop(kc.send(kc.request(Method::DELETE, url), "realm").await);
    }

    async fn authenticate(
        State(state): State<AppState>,
        mut request: Request,
        next: Next,
    ) -> Response {
        match (state.authenticator())(&state, request.headers()).await {
            Ok(actor) => {
                request.extensions_mut().insert(actor);
                next.run(request).await
            }
            Err(error) => error.into_response(),
        }
    }

    fn app(state: &AppState) -> Router {
        Router::new()
            .merge((omz_identity::spec().routes)(state.clone()))
            .merge((crate::spec().routes)(state.clone()))
            .layer(from_fn_with_state(state.clone(), authenticate))
    }

    async fn call(
        app: &Router,
        method: Method,
        uri: &str,
        session: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "work.example.com");
        if let Some(session) = session {
            request = request.header("authorization", format!("Bearer {session}"));
        }
        let body = match body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    async fn login(app: &Router, email: &str, password: &str) -> (StatusCode, Value) {
        let body = json!({"email": email, "password": password});
        call(app, Method::POST, "/api/auth/login", None, Some(body)).await
    }

    fn code(answer: &Value) -> &str {
        answer["error"]["code"].as_str().unwrap_or_default()
    }

    fn token_of(answer: &Value) -> String {
        let url = answer["invite_link"]["url"]
            .as_str()
            .or_else(|| answer["url"].as_str())
            .unwrap();
        assert!(url.starts_with(&format!("{PUBLIC}/join/")), "{url}");
        url.rsplit('/').next().unwrap().to_owned()
    }

    async fn start(kind: &str) -> Option<(AppState, Database)> {
        let config = config()?;
        let db = Database::create().await?;
        let state = AppState::new(
            config,
            vec![omz_identity::spec(), crate::spec()],
            omz_identity::authenticator(),
        )
        .unwrap();
        state
            .attach_db(Db::connect(&db.url).await.unwrap())
            .await
            .unwrap();
        let pool = state.db().unwrap().pool();
        settings::set(pool, REALM_SETTING, &realm(kind))
            .await
            .unwrap();
        drop_realm(&state).await;
        omz_identity::bootstrap(&state).await.unwrap();
        omz_identity::set_public_url(&state, PUBLIC).await.unwrap();
        Some((state, db))
    }

    async fn admin_session(state: &AppState, app: &Router) -> String {
        let admin = NewPerson {
            name: "Grace Admin".to_owned(),
            email: "grace@example.com".to_owned(),
            password: Some(Secret::new(ADMIN_PASSWORD)),
            password_kind: PasswordKind::Permanent,
            roles: vec!["admin".to_owned()],
            title: None,
            department: None,
            department_id: None,
            team_ids: Vec::new(),
            manager_id: None,
        };
        crate::create_person(state, &admin).await.unwrap();
        let (status, answer) = login(app, "grace@example.com", ADMIN_PASSWORD).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["session"].as_str().unwrap().to_owned()
    }

    #[tokio::test]
    async fn invites_and_secondary_emails_against_keycloak() {
        let Some((state, db)) = start("").await else {
            eprintln!("skipped: Keycloak or database settings are not set");
            return;
        };
        let app = app(&state);
        let admin = admin_session(&state, &app).await;
        let (lin, lin_session) = invite_and_join(&app, &admin).await;
        secondary_emails(&app, &admin, lin, &lin_session).await;
        primary_moves(&state, &app, lin, &lin_session).await;
        link_lifecycle(&state, &app, &admin).await;
        audited(&state).await;
        drop_realm(&state).await;
        db.drop().await;
    }

    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one scenario, checked step by step"
    )]
    async fn invite_and_join(app: &Router, admin: &str) -> (Uuid, String) {
        let body = json!({"name": "Lin Example", "email": "Lin@Example.com", "roles": ["member"],
                          "invite": {"expires_in_days": 3, "email_editable": true}});
        let (status, created) =
            call(app, Method::POST, "/api/v1/people", Some(admin), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        assert_eq!(created["email"], "lin@example.com");
        assert_eq!(created["joined_at"], Value::Null);
        assert_eq!(created["invite"]["state"], "open");
        assert_eq!(created["invite_link"]["email_editable"], true);
        let lin: Uuid = created["id"].as_str().unwrap().parse().unwrap();
        let token = token_of(&created);
        let one_time = omz_identity::invite_password(&token);
        let (status, _) = login(app, "lin@example.com", &one_time).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "Keycloak never holds the link's password"
        );

        let open = json!({"token": token});
        let (status, view) = call(
            app,
            Method::POST,
            "/api/v1/people/invites/open",
            None,
            Some(open.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["email"], "lin@example.com");
        assert_eq!(view["server"], "work.example.com");
        assert_eq!(view["invited_by"], "Grace Admin");
        assert_eq!(view["password"], one_time);

        let accept = "/api/v1/people/invites/accept";
        let wrong = json!({"token": token, "password": "guess"});
        let (status, _) = call(app, Method::POST, accept, None, Some(wrong)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let first = json!({"token": token, "password": one_time});
        let (status, answer) = call(app, Method::POST, accept, None, Some(first)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        assert_eq!(code(&answer), "password_change_required");
        let clashing = json!({"token": token, "password": one_time, "email": "grace@example.com", "new_password": LIN_PASSWORD});
        let (status, answer) = call(app, Method::POST, accept, None, Some(clashing)).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "email_taken")
        );
        let done = json!({"token": token, "password": one_time, "email": "lin@other.example", "new_password": LIN_PASSWORD});
        let (status, answer) = call(app, Method::POST, accept, None, Some(done.clone())).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["user"]["id"], json!(lin));
        let session = answer["session"].as_str().unwrap().to_owned();

        let (status, again) = call(
            app,
            Method::POST,
            "/api/v1/people/invites/open",
            None,
            Some(open),
        )
        .await;
        assert_eq!((status, code(&again)), (StatusCode::GONE, "invite_used"));
        let (status, again) = call(app, Method::POST, accept, None, Some(done)).await;
        assert_eq!((status, code(&again)), (StatusCode::GONE, "invite_used"));
        let (_, person) = call(
            app,
            Method::GET,
            &format!("/api/v1/people/{lin}"),
            Some(admin),
            None,
        )
        .await;
        assert_eq!(person["email"], "lin@other.example");
        assert!(person["joined_at"].is_string());
        assert_eq!(person["invite"], Value::Null);
        let (status, _) = login(app, "lin@other.example", LIN_PASSWORD).await;
        assert_eq!(status, StatusCode::OK);
        let (status, answer) = call(
            app,
            Method::POST,
            &format!("/api/v1/people/{lin}/invite"),
            Some(admin),
            None,
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "already_joined")
        );
        (lin, session)
    }

    #[expect(
        clippy::cognitive_complexity,
        reason = "one scenario, checked step by step"
    )]
    async fn secondary_emails(app: &Router, admin: &str, lin: Uuid, session: &str) {
        let path = format!("/api/v1/people/{lin}/emails");
        let add = json!({"email": " Lin.Alt@Example.com "});
        let (status, listed) =
            call(app, Method::POST, &path, Some(session), Some(add.clone())).await;
        assert_eq!(status, StatusCode::CREATED, "{listed}");
        assert_eq!(
            listed["items"],
            json!([{"email": "lin@other.example", "primary": true}, {"email": "lin.alt@example.com", "primary": false}])
        );
        let (status, answer) = login(app, "LIN.ALT@example.com", LIN_PASSWORD).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "a secondary email signs in: {answer}"
        );
        assert_eq!(answer["user"]["id"], json!(lin));
        let (status, _) = login(app, "lin.alt@example.com", "wrong password").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, answer) = call(app, Method::POST, &path, Some(session), Some(add)).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "email_taken")
        );
        let grace_emails = "/api/v1/people/grace@example.com/emails";
        let lin_alt = json!({"email": "lin.alt@example.com"});
        let (status, answer) =
            call(app, Method::POST, grace_emails, Some(admin), Some(lin_alt)).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "email_taken")
        );
        let grace = json!({"email": "grace@example.com"});
        let (status, answer) = call(app, Method::POST, &path, Some(session), Some(grace)).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "email_taken")
        );
        let clash =
            json!({"name": "Clash", "email": "lin.alt@example.com", "password": "another one 99"});
        let (status, answer) = call(
            app,
            Method::POST,
            "/api/v1/people",
            Some(admin),
            Some(clash),
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "email_taken")
        );
        let other = json!({"email": "someone@example.com"});
        let (status, _) = call(app, Method::POST, grace_emails, Some(session), Some(other)).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "members change only their own emails"
        );

        let (_, found) = call(
            app,
            Method::GET,
            "/api/v1/people?q=lin.alt",
            Some(admin),
            None,
        )
        .await;
        let ids: Vec<&str> = found["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["id"].as_str())
            .collect();
        assert_eq!(ids, [lin.to_string()]);
        assert_eq!(
            found["items"][0]["secondary_emails"],
            json!(["lin.alt@example.com"])
        );
    }

    #[expect(
        clippy::cognitive_complexity,
        reason = "one scenario, checked step by step"
    )]
    async fn primary_moves(state: &AppState, app: &Router, lin: Uuid, session: &str) {
        let primary = format!("/api/v1/people/{lin}/emails/lin.alt@example.com/primary");
        let (status, listed) = call(app, Method::POST, &primary, Some(session), None).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(
            listed["items"],
            json!([{"email": "lin.alt@example.com", "primary": true}, {"email": "lin@other.example", "primary": false}])
        );
        let user = Keycloak::new(state)
            .await
            .unwrap()
            .get_user(lin)
            .await
            .unwrap();
        assert_eq!(user.email, "lin.alt@example.com");
        assert_eq!(
            user.attributes.get("secondary_emails"),
            Some(&vec!["lin@other.example".to_owned()])
        );
        for email in ["lin.alt@example.com", "lin@other.example"] {
            let (status, answer) = login(app, email, LIN_PASSWORD).await;
            assert_eq!(status, StatusCode::OK, "{email}: {answer}");
        }
        let (_, me) = call(app, Method::GET, "/api/me", Some(session), None).await;
        assert_eq!(me["email"], "lin.alt@example.com");

        let remove = |email: &str| format!("/api/v1/people/{lin}/emails/{email}");
        let (status, answer) = call(
            app,
            Method::DELETE,
            &remove("lin.alt@example.com"),
            Some(session),
            None,
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "primary_email")
        );
        let (status, listed) = call(
            app,
            Method::DELETE,
            &remove("lin@other.example"),
            Some(session),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);
        let (status, _) = login(app, "lin@other.example", LIN_PASSWORD).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "a removed email no longer signs in, nor the old username"
        );
        let (status, _) = call(
            app,
            Method::DELETE,
            &remove("lin@other.example"),
            Some(session),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[expect(
        clippy::cognitive_complexity,
        reason = "one scenario, checked step by step"
    )]
    async fn link_lifecycle(state: &AppState, app: &Router, admin: &str) {
        let body = json!({"name": "Ray Example", "email": "ray@example.com"});
        let (status, created) =
            call(app, Method::POST, "/api/v1/people", Some(admin), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        assert_eq!(created["invite_link"]["email_editable"], false);
        let first = token_of(&created);
        let ray = created["id"].as_str().unwrap().to_owned();
        let invite = |query: &str| format!("/api/v1/people/ray@example.com/invite{query}");
        let (status, answer) = call(
            app,
            Method::POST,
            &invite("?expires_in_days=31"),
            Some(admin),
            None,
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "invalid_expiry")
        );
        let (status, issued) = call(
            app,
            Method::POST,
            &invite("?expires_in_days=14"),
            Some(admin),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{issued}");
        let second = token_of(&issued);
        let open = |token: &str| json!({"token": token});
        let opened = "/api/v1/people/invites/open";
        let (status, answer) = call(app, Method::POST, opened, None, Some(open(&first))).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::GONE, "invite_revoked")
        );
        let one_time = omz_identity::invite_password(&second);
        let locked = json!({"token": second, "password": one_time, "email": "ray@other.example", "new_password": "x y z 123456"});
        let (status, answer) = call(
            app,
            Method::POST,
            "/api/v1/people/invites/accept",
            None,
            Some(locked),
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "email_locked")
        );

        sqlx::query("UPDATE omz.people_invites SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND revoked_at IS NULL")
            .execute(state.db().unwrap().pool())
            .await
            .unwrap();
        let (status, answer) = call(app, Method::POST, opened, None, Some(open(&second))).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::GONE, "invite_expired")
        );
        let (_, person) = call(
            app,
            Method::GET,
            &format!("/api/v1/people/{ray}"),
            Some(admin),
            None,
        )
        .await;
        assert_eq!(person["invite"]["state"], "expired");

        let (status, _) = call(app, Method::DELETE, &invite(""), Some(admin), None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(app, Method::DELETE, &invite(""), Some(admin), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, answer) =
            call(app, Method::POST, opened, None, Some(open("not-a-token"))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
    }

    async fn person(app: &Router, admin: &str, name: &str, email: &str, roles: &[&str]) -> Uuid {
        let body = json!({"name": name, "email": email, "roles": roles, "password": LIN_PASSWORD});
        let (status, created) =
            call(app, Method::POST, "/api/v1/people", Some(admin), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        created["id"].as_str().unwrap().parse().unwrap()
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines, reason = "one scenario, checked step by step")]
    async fn delete_removes_the_account_against_keycloak() {
        let Some((state, db)) = start("-delete").await else {
            eprintln!("skipped: Keycloak or database settings are not set");
            return;
        };
        let app = app(&state);
        let admin = admin_session(&state, &app).await;
        let pool = state.db().unwrap().pool().clone();
        let grace: Uuid =
            sqlx::query_scalar("SELECT id FROM omz.people WHERE email = 'grace@example.com'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let (status, answer) = call(
            &app,
            Method::DELETE,
            &format!("/api/v1/people/{grace}"),
            Some(&admin),
            None,
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "self"),
            "{answer}"
        );

        let hr = person(
            &app,
            &admin,
            "Hana People",
            "hana@example.com",
            &["people:admin"],
        )
        .await;
        let (status, hr_login) = login(&app, "hana@example.com", LIN_PASSWORD).await;
        assert_eq!(status, StatusCode::OK, "{hr_login}");
        let hr_session = hr_login["session"].as_str().unwrap().to_owned();
        let (status, answer) = call(
            &app,
            Method::DELETE,
            "/api/v1/people/grace@example.com",
            Some(&hr_session),
            None,
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "last_admin"),
            "{answer}"
        );

        let dee = person(&app, &admin, "Dee Leaving", "dee@example.com", &["member"]).await;
        let (status, listed) = call(
            &app,
            Method::POST,
            &format!("/api/v1/people/{dee}/emails"),
            Some(&admin),
            Some(json!({"email": "dee.alt@example.com"})),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{listed}");
        sqlx::query("UPDATE omz.people SET manager_id = $1 WHERE id = $2")
            .bind(dee)
            .bind(hr)
            .execute(&pool)
            .await
            .unwrap();
        let (status, _) = login(&app, "dee@example.com", LIN_PASSWORD).await;
        assert_eq!(status, StatusCode::OK);

        let (status, answer) = call(
            &app,
            Method::DELETE,
            "/api/v1/people/DEE.ALT@example.com",
            Some(&hr_session),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{answer}");
        let kc = Keycloak::new(&state).await.unwrap();
        assert!(matches!(
            kc.get_user(dee).await,
            Err(omz_core::Error::NotFound { .. })
        ));
        assert!(
            kc.user_by_alias("dee.alt@example.com")
                .await
                .unwrap()
                .is_none()
        );
        let (status, _) = login(&app, "dee@example.com", LIN_PASSWORD).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = call(
            &app,
            Method::GET,
            &format!("/api/v1/people/{dee}"),
            Some(&admin),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let left: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM omz.people_emails WHERE person_id = $1) \
                  + (SELECT count(*) FROM omz.people WHERE manager_id = $1)",
        )
        .bind(dee)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(left, 0);
        let (actor_id, data): (Option<Uuid>, Value) = sqlx::query_as(
            "SELECT actor_id, data FROM omz.audit_log WHERE action = 'people.delete' AND target = $1",
        )
        .bind(format!("person:{dee}"))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((actor_id, data), (Some(hr), Value::Null));
        drop(kc);
        drop_realm(&state).await;
        db.drop().await;
    }

    async fn audited(state: &AppState) {
        let pool = state.db().unwrap().pool();
        let actions: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT action FROM omz.audit_log WHERE action LIKE 'people.%' ORDER BY action",
        )
        .fetch_all(pool)
        .await
        .unwrap();
        for action in [
            "people.email_add",
            "people.email_primary",
            "people.email_remove",
            "people.invite_accept",
            "people.invite_create",
            "people.invite_revoke",
        ] {
            assert!(
                actions.iter().any(|a| a == action),
                "{action} in {actions:?}"
            );
        }
        let leaks: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE data::text ILIKE '%password%' OR data::text ILIKE '%token%'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(leaks, 0);
    }
}
