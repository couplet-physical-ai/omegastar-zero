use axum::http::header::{AUTHORIZATION, COOKIE, LOCATION, SET_COOKIE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use omz_core::config::Secret;
use omz_core::{Actor, Config, Error, Mode, settings};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bootstrap::{GOOGLE_SETTING, PASSKEY_SETTING};
use crate::kc::Enabled;
use crate::testing::{TempDb, app, call, remember, state};
use crate::{
    PUBLIC_URL_SETTING, authenticator, create_api_key, create_session, revoke_keys, set_public_url,
};

fn header(name: HeaderName, value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(name, HeaderValue::from_str(value).unwrap());
    headers
}

#[tokio::test]
async fn sessions_resolve_until_they_expire_or_their_user_is_disabled() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let auth = authenticator();
    let user = Uuid::now_v7();
    remember(user, &["member", "people:read"], Enabled::Yes);
    let token = create_session(&state, user).await.unwrap();
    assert!(token.starts_with("omz_s_"));
    let expected = Actor::User {
        id: user,
        email: format!("{}@example.com", user.simple()),
        roles: vec!["member".into(), "people:read".into()],
    };
    let cookie = header(COOKIE, &format!("a=b; omz_session={token}"));
    let bearer = header(AUTHORIZATION, &format!("Bearer {token}"));
    assert_eq!(auth(&state, &cookie).await.unwrap(), expected);
    assert_eq!(auth(&state, &bearer).await.unwrap(), expected);

    let stale_cookie = header(COOKIE, "omz_session=omz_s_unknown");
    let stale_bearer = header(AUTHORIZATION, "Bearer omz_s_unknown");
    assert_eq!(auth(&state, &stale_cookie).await.unwrap(), Actor::Anonymous);
    assert!(matches!(
        auth(&state, &stale_bearer).await,
        Err(Error::Unauthorized)
    ));

    let pool = state.db().unwrap().pool();
    let expires: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM expires_at - now())::float8 FROM omz.access_sessions",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        (29.9 * 86400.0..=30.0 * 86400.0).contains(&expires),
        "{expires}"
    );
    sqlx::query("UPDATE omz.access_sessions SET expires_at = now() - interval '1 second'")
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(auth(&state, &cookie).await.unwrap(), Actor::Anonymous);

    let disabled = Uuid::now_v7();
    remember(disabled, &["admin"], Enabled::No);
    let token = create_session(&state, disabled).await.unwrap();
    let bearer = header(AUTHORIZATION, &format!("Bearer {token}"));
    assert!(matches!(
        auth(&state, &bearer).await,
        Err(Error::Unauthorized)
    ));
    db.drop().await;
}

#[tokio::test]
async fn me_and_logout_work_with_the_session_cookie() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let user = Uuid::now_v7();
    remember(user, &["member", "people:read"], Enabled::Yes);
    let token = create_session(&state, user).await.unwrap();
    let cookie = format!("omz_session={token}");
    let (status, _, me) = call(&app, Method::GET, "/api/me", &[("cookie", &cookie)], None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        me,
        json!({
            "id": user,
            "email": format!("{}@example.com", user.simple()),
            "name": "Ada Lovelace",
            "roles": ["member", "people:read"],
            "permissions": ["people:read"],
            "photo_url": format!("/api/v1/people/{user}/photo"),
        })
    );
    let (status, headers, _) = call(
        &app,
        Method::POST,
        "/api/auth/logout",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(
        headers[SET_COOKIE]
            .to_str()
            .unwrap()
            .starts_with("omz_session=; Path=/; Max-Age=0")
    );
    let (status, _, body) = call(&app, Method::GET, "/api/me", &[("cookie", &cookie)], None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"]["code"], json!("unauthorized"));
    let (status, _, _) = call(&app, Method::POST, "/api/auth/logout", &[], None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    db.drop().await;
}

#[tokio::test]
async fn api_keys_are_created_with_held_scopes_and_listed_without_tokens() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let owner = Uuid::now_v7();
    remember(
        owner,
        &["member", "people:read", "people:write"],
        Enabled::Yes,
    );
    let session = format!("Bearer {}", create_session(&state, owner).await.unwrap());
    let auth = [("authorization", session.as_str())];

    for (body, status, code, fields) in [
        (
            json!({"name": "x", "scopes": ["admin"]}),
            StatusCode::FORBIDDEN,
            "forbidden",
            Value::Null,
        ),
        (
            json!({"name": "x", "scopes": ["chat:nope"]}),
            StatusCode::BAD_REQUEST,
            "invalid_scopes",
            json!({"scopes": "chat:nope is not a scope"}),
        ),
        (
            json!({"name": " ", "scopes": ["member"]}),
            StatusCode::BAD_REQUEST,
            "invalid_name",
            json!({"name": "Use 1 to 100 characters"}),
        ),
        (
            json!({"name": "x".repeat(101)}),
            StatusCode::BAD_REQUEST,
            "invalid_name",
            json!({"name": "Use 1 to 100 characters"}),
        ),
    ] {
        let (got, _, answer) = call(&app, Method::POST, "/api/keys", &auth, Some(body)).await;
        assert_eq!(
            (got, answer["error"]["code"].as_str()),
            (status, Some(code))
        );
        assert_eq!(answer["error"]["fields"], fields, "{code}");
    }
    let (status, _, created) = call(
        &app,
        Method::POST,
        "/api/keys",
        &auth,
        Some(json!({"name": " cli ", "scopes": ["people:read", "people:write"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["name"], json!("cli"));
    assert_eq!(created["scopes"], json!(["people:read", "people:write"]));
    let key = created["token"].as_str().unwrap().to_owned();
    assert!(key.starts_with("omz_k_"));
    let (_, _, all) = call(
        &app,
        Method::POST,
        "/api/keys",
        &auth,
        Some(json!({"name": "all"})),
    )
    .await;
    assert_eq!(
        all["scopes"],
        json!(["member", "people:read", "people:write"])
    );

    let (status, _, listed) = call(&app, Method::GET, "/api/keys", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    let items = listed["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], created["id"]);
    assert_eq!(items[0]["last_used_at"], Value::Null);
    assert!(items[0].get("token").is_none());
    db.drop().await;
}

#[tokio::test]
async fn api_keys_use_scopes_their_owner_still_holds() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let owner = Uuid::now_v7();
    remember(
        owner,
        &["member", "people:read", "people:write"],
        Enabled::Yes,
    );
    let session = format!("Bearer {}", create_session(&state, owner).await.unwrap());
    let auth = [("authorization", session.as_str())];
    let (_, _, created) = call(
        &app,
        Method::POST,
        "/api/keys",
        &auth,
        Some(json!({"name": "cli", "scopes": ["people:read", "people:write"]})),
    )
    .await;
    let key = created["token"].as_str().unwrap().to_owned();

    let bearer = format!("Bearer {key}");
    let (status, _, me) = call(
        &app,
        Method::GET,
        "/api/me",
        &[("authorization", &bearer)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["roles"], json!(["people:read", "people:write"]));
    assert_eq!(me["permissions"], json!(["people:read", "people:write"]));
    let (_, _, listed) = call(&app, Method::GET, "/api/keys", &auth, None).await;
    assert!(listed["items"][0]["last_used_at"].is_string());

    remember(owner, &["member", "people:read"], Enabled::Yes);
    let actor = authenticator()(&state, &header(AUTHORIZATION, &bearer))
        .await
        .unwrap();
    let key_id: Uuid = serde_json::from_value(created["id"].clone()).unwrap();
    assert_eq!(
        actor,
        Actor::ApiKey {
            key_id,
            owner,
            scopes: vec!["people:read".into()]
        }
    );
    remember(owner, &["member", "people:read"], Enabled::No);
    assert!(matches!(
        authenticator()(&state, &header(AUTHORIZATION, &bearer)).await,
        Err(Error::Unauthorized)
    ));
    remember(owner, &["member", "people:read"], Enabled::Yes);

    let path = format!("/api/keys/{key_id}");
    let (status, _, _) = call(&app, Method::DELETE, &path, &auth, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = call(&app, Method::DELETE, &path, &auth, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(matches!(
        authenticator()(&state, &header(AUTHORIZATION, &bearer)).await,
        Err(Error::Unauthorized)
    ));
    db.drop().await;
}

#[tokio::test]
async fn revoking_an_owner_s_keys_stops_them_all() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let (owner, other) = (Uuid::now_v7(), Uuid::now_v7());
    remember(owner, &["member"], Enabled::Yes);
    remember(other, &["member"], Enabled::Yes);
    let scopes = ["member".to_owned()];
    let first = create_api_key(&state, owner, "a", &scopes).await.unwrap();
    let second = create_api_key(&state, owner, "b", &scopes).await.unwrap();
    let kept = create_api_key(&state, other, "c", &scopes).await.unwrap();
    assert_eq!(revoke_keys(&state, owner).await.unwrap(), 2);
    assert_eq!(revoke_keys(&state, owner).await.unwrap(), 0);
    for (token, status) in [
        (&first.token, StatusCode::UNAUTHORIZED),
        (&second.token, StatusCode::UNAUTHORIZED),
        (&kept.token, StatusCode::OK),
    ] {
        let bearer = format!("Bearer {token}");
        let (got, _, _) = call(
            &app,
            Method::GET,
            "/api/me",
            &[("authorization", &bearer)],
            None,
        )
        .await;
        assert_eq!(got, status);
    }
    db.drop().await;
}

#[tokio::test]
async fn only_owners_and_admins_revoke_keys() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let owner = Uuid::now_v7();
    remember(owner, &["member"], Enabled::Yes);
    let key = create_api_key(&state, owner, "ci", &["member".to_owned()])
        .await
        .unwrap();
    let admin = Uuid::now_v7();
    remember(admin, &["admin"], Enabled::Yes);
    let session = format!("Bearer {}", create_session(&state, admin).await.unwrap());
    let path = format!("/api/keys/{}", key.id);
    let other = Uuid::now_v7();
    remember(other, &["member"], Enabled::Yes);
    let stranger = format!("Bearer {}", create_session(&state, other).await.unwrap());
    let (status, _, _) = call(
        &app,
        Method::DELETE,
        &path,
        &[("authorization", &stranger)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, _, theirs) = call(
        &app,
        Method::GET,
        "/api/keys",
        &[("authorization", &stranger)],
        None,
    )
    .await;
    assert_eq!(theirs["items"], json!([]));
    let (status, _, _) = call(
        &app,
        Method::DELETE,
        &path,
        &[("authorization", &session)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, uri) in [(Method::GET, "/api/keys"), (Method::GET, "/api/me")] {
        let (status, _, _) = call(&app, method, uri, &[], None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
    }
    let (status, _, _) = call(
        &app,
        Method::POST,
        "/api/keys",
        &[],
        Some(json!({"name": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    db.drop().await;
}

#[tokio::test]
async fn the_setup_token_works_only_in_setup_mode() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let config = Config {
        setup_token: Some(Secret::new("tok")),
        ..Config::default()
    };
    let state = state(config, &db).await;
    let auth = authenticator();
    let setup = header(AUTHORIZATION, "Setup tok");
    assert_eq!(auth(&state, &setup).await.unwrap(), Actor::Setup);
    assert!(matches!(
        auth(&state, &header(AUTHORIZATION, "Setup no")).await,
        Err(Error::Unauthorized)
    ));
    assert_eq!(
        auth(&state, &HeaderMap::new()).await.unwrap(),
        Actor::Anonymous
    );
    state.set_mode(Mode::Ready);
    assert!(matches!(
        auth(&state, &setup).await,
        Err(Error::Unauthorized)
    ));
    db.drop().await;
}

#[tokio::test]
async fn providers_report_google_once_configured() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let (status, _, body) = call(&app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(
        (status, body),
        (
            StatusCode::OK,
            json!({"password": true, "google": false, "passkey": false})
        )
    );
    settings::set(state.db().unwrap().pool(), GOOGLE_SETTING, &true)
        .await
        .unwrap();
    let (_, _, body) = call(&app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(
        body,
        json!({"password": true, "google": true, "passkey": false})
    );
    settings::set(
        state.db().unwrap().pool(),
        PASSKEY_SETTING,
        &Some("work.example.com"),
    )
    .await
    .unwrap();
    let (_, _, body) = call(&app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(body["passkey"], true);
    db.drop().await;
}

fn query_value(location: &str, key: &str) -> String {
    let url = reqwest::Url::parse(location).unwrap();
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .unwrap()
}

#[tokio::test]
async fn google_sign_in_keeps_a_one_time_pkce_state() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let (status, headers, _) = call(
        &app,
        Method::GET,
        "/api/auth/google/start",
        &[("host", "198.51.100.1:7443")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let location = headers[LOCATION].to_str().unwrap().to_owned();
    assert!(
        location
            .starts_with("https://198.51.100.1:7443/kc/realms/omz/protocol/openid-connect/auth?")
    );
    assert_eq!(
        query_value(&location, "redirect_uri"),
        "https://198.51.100.1:7443/api/auth/callback"
    );
    assert_eq!(query_value(&location, "kc_idp_hint"), "google");

    settings::set(
        state.db().unwrap().pool(),
        PUBLIC_URL_SETTING,
        &"https://work.example.com",
    )
    .await
    .unwrap();
    let (_, headers, _) = call(&app, Method::GET, "/api/auth/google/start", &[], None).await;
    let location = headers[LOCATION].to_str().unwrap().to_owned();
    assert_eq!(
        query_value(&location, "redirect_uri"),
        "https://work.example.com/api/auth/callback"
    );
    let login_state = query_value(&location, "state");
    let callback = format!("/api/auth/callback?code=c&state={login_state}");
    let (status, _, body) = call(&app, Method::GET, &callback, &[], None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("not_ready")),
        "the state is valid, but no client secret is stored yet"
    );
    let (status, _, body) = call(&app, Method::GET, &callback, &[], None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_login_state"))
    );

    let (_, headers, _) = call(&app, Method::GET, "/api/auth/google/start", &[], None).await;
    let login_state = query_value(headers[LOCATION].to_str().unwrap(), "state");
    sqlx::query("UPDATE omz.access_login_states SET expires_at = now() - interval '1 second'")
        .execute(state.db().unwrap().pool())
        .await
        .unwrap();
    let callback = format!("/api/auth/callback?code=c&state={login_state}");
    let (status, _, _) = call(&app, Method::GET, &callback, &[], None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, headers, _) = call(
        &app,
        Method::GET,
        "/api/auth/callback?error=access_denied",
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[LOCATION], "/?login_error=access_denied");
    db.drop().await;
}

#[tokio::test]
async fn google_start_needs_some_public_address() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let other = TempDb::create().await.unwrap();
    let domain = Config {
        domain: Some("work.example.com".into()),
        ..Config::default()
    };
    let with_domain = state(domain, &other).await;
    let state = state(Config::default(), &db).await;
    let (status, _, body) = call(
        &app(&state),
        Method::GET,
        "/api/auth/google/start",
        &[],
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("no_public_url"))
    );
    let (_, response, _) = call(
        &app(&with_domain),
        Method::GET,
        "/api/auth/google/start",
        &[],
        None,
    )
    .await;
    assert!(
        response[LOCATION]
            .to_str()
            .unwrap()
            .starts_with("https://work.example.com/kc/realms/omz/")
    );
    other.drop().await;
    db.drop().await;
}

fn admin_writes(user: Uuid) -> Vec<(Method, String, Option<Value>)> {
    vec![
        (
            Method::POST,
            "/api/v1/access/roles".to_owned(),
            Some(json!({"name": "x", "permissions": []})),
        ),
        (Method::DELETE, "/api/v1/access/roles/x".to_owned(), None),
        (
            Method::PUT,
            "/api/v1/access/roles/x".to_owned(),
            Some(json!({"permissions": []})),
        ),
        (
            Method::PUT,
            format!("/api/v1/access/groups/{user}/roles"),
            Some(json!({"roles": []})),
        ),
        (
            Method::PUT,
            format!("/api/v1/access/users/{user}/roles"),
            Some(json!({"roles": []})),
        ),
        (
            Method::POST,
            "/api/v1/access/groups".to_owned(),
            Some(json!({"name": "x"})),
        ),
        (
            Method::DELETE,
            format!("/api/v1/access/groups/{user}"),
            None,
        ),
        (
            Method::PUT,
            format!("/api/v1/access/groups/{user}/members/{user}"),
            None,
        ),
        (
            Method::DELETE,
            format!("/api/v1/access/groups/{user}/members/{user}"),
            None,
        ),
        (
            Method::POST,
            format!("/api/v1/access/users/{user}/password"),
            Some(json!({"temporary": true})),
        ),
        (
            Method::DELETE,
            format!("/api/v1/access/users/{user}/passkeys"),
            None,
        ),
    ]
}

#[tokio::test]
async fn access_api_checks_permissions_before_keycloak() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let member = Uuid::now_v7();
    remember(member, &["member", "access:read"], Enabled::Yes);
    let session = format!("Bearer {}", create_session(&state, member).await.unwrap());
    let auth = [("authorization", session.as_str())];
    let (status, _, body) =
        call(&app, Method::GET, "/api/v1/access/permissions", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["items"][0],
        json!({"id": "access:read", "module": "access", "level": "read"})
    );
    assert_eq!(body["items"].as_array().unwrap().len(), 9);
    let user = Uuid::now_v7();
    let writes = admin_writes(user);
    for (method, uri, body) in writes {
        let (status, _, answer) = call(&app, method, &uri, &auth, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(
            answer["error"]["message"],
            json!("missing permission access:admin")
        );
    }
    let reads = [
        "/api/v1/access/permissions".to_owned(),
        "/api/v1/access/roles".to_owned(),
        "/api/v1/access/users".to_owned(),
        format!("/api/v1/access/users/{user}/roles"),
        format!("/api/v1/access/users/{user}/security"),
        "/api/v1/access/groups".to_owned(),
        format!("/api/v1/access/groups/{user}/members"),
        format!("/api/v1/access/groups/{user}/roles"),
    ];
    for uri in reads {
        let (status, _, _) = call(&app, Method::GET, &uri, &[], None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
    }
    db.drop().await;
}

#[tokio::test]
async fn people_readers_may_list_groups_but_nothing_else_in_access() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    for (roles, groups) in [
        (&["member", "people:read"][..], true),
        (&["member"][..], false),
    ] {
        let person = Uuid::now_v7();
        remember(person, roles, Enabled::Yes);
        let session = format!("Bearer {}", create_session(&state, person).await.unwrap());
        let auth = [("authorization", session.as_str())];
        let (status, _, body) = call(&app, Method::GET, "/api/v1/access/groups", &auth, None).await;
        assert_eq!(status == StatusCode::FORBIDDEN, !groups, "{roles:?} {body}");
        let (status, _, body) = call(&app, Method::GET, "/api/v1/access/users", &auth, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{roles:?}");
        assert_eq!(
            body["error"]["message"],
            json!("missing permission access:read")
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn public_urls_are_http_and_stored_without_a_trailing_slash() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let pool = state.db().unwrap().pool();
    for bad in ["ftp://work.example.com", "work.example.com"] {
        assert!(matches!(
            set_public_url(&state, bad).await,
            Err(Error::BadRequest {
                code: "invalid_url",
                ..
            })
        ));
    }
    for (url, stored) in [
        ("http://work.example.com/", "http://work.example.com"),
        (
            "https://work.example.com:7443",
            "https://work.example.com:7443",
        ),
    ] {
        set_public_url(&state, url).await.unwrap();
        let got: Option<String> = settings::get(pool, PUBLIC_URL_SETTING).await.unwrap();
        assert_eq!(got.as_deref(), Some(stored));
    }
    db.drop().await;
}

/// Method, path, body, the code and the field `error.fields` names.
type AdminCase = (
    Method,
    String,
    Option<Value>,
    &'static str,
    Option<&'static str>,
);

fn invalid_admin_requests(user: Uuid) -> Vec<AdminCase> {
    vec![
        (
            Method::PUT,
            format!("/api/v1/access/users/{user}/roles"),
            Some(json!({"roles": ["member", "offline_access"]})),
            "invalid_role",
            Some("roles"),
        ),
        (
            Method::POST,
            "/api/v1/access/roles".to_owned(),
            Some(json!({"name": "Admin!", "permissions": []})),
            "invalid_role_name",
            Some("name"),
        ),
        (
            Method::POST,
            "/api/v1/access/roles".to_owned(),
            Some(json!({"name": "ok", "permissions": ["x:read"]})),
            "unknown_permission",
            Some("permissions"),
        ),
        (
            Method::DELETE,
            "/api/v1/access/roles/admin".to_owned(),
            None,
            "builtin_role",
            None,
        ),
        (
            Method::PUT,
            "/api/v1/access/roles/auditor".to_owned(),
            Some(json!({"permissions": ["x:read"]})),
            "unknown_permission",
            Some("permissions"),
        ),
        (
            Method::PUT,
            format!("/api/v1/access/groups/{user}/roles"),
            Some(json!({"roles": ["uma_authorization"]})),
            "invalid_role",
            Some("roles"),
        ),
        (
            Method::DELETE,
            "/api/v1/access/roles/people:read".to_owned(),
            None,
            "builtin_role",
            None,
        ),
        (
            Method::POST,
            "/api/v1/access/groups".to_owned(),
            Some(json!({"name": "a/b"})),
            "invalid_group_name",
            Some("name"),
        ),
        (
            Method::POST,
            "/api/v1/access/groups".to_owned(),
            Some(json!({"name": " "})),
            "invalid_group_name",
            Some("name"),
        ),
    ]
}

#[tokio::test]
async fn admin_requests_are_validated_before_keycloak() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let admin = Uuid::now_v7();
    remember(admin, &["admin"], Enabled::Yes);
    let session = format!("Bearer {}", create_session(&state, admin).await.unwrap());
    let auth = [("authorization", session.as_str())];
    let user = Uuid::now_v7();
    let cases = invalid_admin_requests(user);
    for (method, uri, body, code, field) in cases {
        let (status, _, answer) = call(&app, method, &uri, &auth, body).await;
        assert_eq!(
            (status, answer["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some(code)),
            "{uri}"
        );
        let fields = answer["error"]["fields"]
            .as_object()
            .map(|fields| fields.keys().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(fields, field.map(|name| vec![name]), "{uri}");
    }
    let name = "k".repeat(100);
    let (status, _, created) = call(
        &app,
        Method::POST,
        "/api/keys",
        &auth,
        Some(json!({"name": name})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["scopes"], json!(["admin"]));
    db.drop().await;
}

#[tokio::test]
async fn built_in_roles_cannot_be_redefined() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let admin = Uuid::now_v7();
    remember(admin, &["admin"], Enabled::Yes);
    let session = format!("Bearer {}", create_session(&state, admin).await.unwrap());
    for name in ["admin", "member", "people:read", "default-roles-omz"] {
        let (status, _, answer) = call(
            &app,
            Method::PUT,
            &format!("/api/v1/access/roles/{name}"),
            &[("authorization", &session)],
            Some(json!({"permissions": ["people:read"]})),
        )
        .await;
        assert_eq!(
            (status, answer["error"]["code"].as_str()),
            (StatusCode::CONFLICT, Some("builtin_role")),
            "{name}"
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn membership_is_the_email_and_group_paths_cached_until_forgotten() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::config::Service;

    use crate::auth::forget_user;
    use crate::membership;
    use crate::testing::serve;

    let Some(db) = TempDb::create().await else {
        return;
    };
    let asked = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&asked);
    let keycloak = Router::new()
        .route(
            "/kc/realms/master/protocol/openid-connect/token",
            post(|| async { Json(json!({"access_token": "t", "expires_in": 300})) }),
        )
        .route(
            "/kc/admin/realms/omz/users/{id}/groups",
            get(move || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Json(json!([
                    {"id": Uuid::from_u128(1), "name": "platform", "path": "/teams/platform"},
                    {"id": Uuid::from_u128(2), "name": "Engineering", "path": "/departments/Engineering"},
                ]))
            }),
        );
    let config = Config {
        keycloak: Service {
            url: Some(format!("{}/kc", serve(keycloak).await)),
            admin_user: Some("admin".into()),
            admin_password: Some(Secret::new("pw")),
        },
        ..Config::default()
    };
    let state = state(config, &db).await;
    state.set_membership(membership()).unwrap();
    let person = Uuid::now_v7();
    remember(person, &["member"], Enabled::Yes);

    let found = state.membership(person).await.unwrap();
    assert_eq!(found.email, format!("{}@example.com", person.simple()));
    assert_eq!(
        found.groups,
        ["/teams/platform", "/departments/Engineering"]
    );
    assert_eq!(state.membership(person).await.unwrap(), found);
    assert_eq!(
        asked.load(Ordering::SeqCst),
        1,
        "the second answer is cached"
    );

    forget_user(person);
    remember(person, &["member"], Enabled::Yes);
    state.membership(person).await.unwrap();
    assert_eq!(
        asked.load(Ordering::SeqCst),
        2,
        "a forgotten user is asked again"
    );
    db.drop().await;
}
