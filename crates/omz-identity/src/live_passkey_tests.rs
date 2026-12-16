//! Passkeys, passwords and recovery against a real Keycloak, with the same variables as
//! `live_tests`. Passkey credentials are imported rather than registered: the browser ceremony
//! is covered by `tests/e2e/passkey`. Recreates the realm `dev-passkeys` and deletes it at the end.

use std::env;
use std::process;

use axum::Router;
use axum::http::header::LOCATION;
use axum::http::{Method, StatusCode};
use omz_core::config::{Secret, Service};
use omz_core::{AppState, Config, Error, settings};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bootstrap::{GOOGLE_SETTING, PASSKEY_SETTING};
use crate::kc::{Keycloak, REALM_SETTING};
use crate::testing::{TempDb, app, call, state};
use crate::{GoogleSso, bootstrap, configure_google, create_session, reconfigure, set_public_url};

const PUBLIC: &str = "https://work.example.com";
const PASSWORD: &str = "correct horse battery staple";

fn realm() -> String {
    if env::var_os("OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS").is_some() {
        format!("dev-passkeys-{}", process::id())
    } else {
        "dev-passkeys".to_owned()
    }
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

async fn drop_realm(state: &AppState) {
    let kc = Keycloak::master(state, realm()).await.unwrap();
    match kc
        .send(kc.request(Method::DELETE, kc.url(&[]).unwrap()), "realm")
        .await
    {
        Ok(_) | Err(Error::NotFound { .. }) => {}
        Err(error) => panic!("cannot delete realm {}: {error:?}", realm()),
    }
}

#[tokio::test]
async fn passkeys_passwords_and_recovery_against_keycloak() {
    let Some(config) = config() else {
        eprintln!("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set");
        return;
    };
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(config, &db).await;
    settings::set(state.db().unwrap().pool(), REALM_SETTING, &realm())
        .await
        .unwrap();
    drop_realm(&state).await;
    bootstrap(&state).await.unwrap();
    set_public_url(&state, PUBLIC).await.unwrap();
    let kc = Keycloak::new(&state).await.unwrap();
    let app = app(&state);

    let admin = admin(&kc, &app).await;
    policy_follows_the_public_url(&state, &app).await;
    let kc = Keycloak::new(&state).await.unwrap();
    let ada = import_user(&kc, "ada@example.com", Some(PASSWORD), &["Laptop", "Phone"]).await;
    let session = signed_in(&app, "ada@example.com", PASSWORD).await;
    let passkeys = list_and_rename(&app, &session).await;
    passkey_only(&app, &session, &passkeys).await;
    first_password(&state, &app, ada).await;
    admin_reset(&kc, &app, &admin, ada).await;
    let session = signed_in(&app, "ada@example.com", "chosen by ada").await;
    admin_chosen_password(&app, &admin, ada, &session).await;
    clear_passkeys(&kc, &app, &admin, ada).await;
    not_ready(&kc, &app, &admin).await;
    browser_flows(&app, &session).await;
    audited(&state).await;
    linked_and_left_alone(&state, &kc, &app, &admin).await;

    drop_realm(&state).await;
    db.drop().await;
}

/// The realm, read with a fresh token: a new frontend URL voids the old ones.
async fn realm_rep(state: &AppState) -> Value {
    let kc = Keycloak::new(state).await.unwrap();
    kc.get_json(kc.url(&[]).unwrap(), "realm").await.unwrap()
}

async fn policy_follows_the_public_url(state: &AppState, app: &Router) {
    let rep = realm_rep(state).await;
    let kc = Keycloak::new(state).await.unwrap();
    let policy = |field: &str| rep[format!("webAuthnPolicyPasswordless{field}")].clone();
    assert_eq!(
        [
            policy("RpId"),
            policy("PasskeysEnabled"),
            policy("Mediation"),
            policy("ResidentKey")
        ],
        [
            json!("work.example.com"),
            json!(true),
            json!("conditional"),
            json!("required")
        ]
    );
    let clients: Vec<Value> = kc
        .get_json(kc.url(&["clients"]).unwrap(), "client")
        .await
        .unwrap();
    let ours = clients
        .iter()
        .find(|c| c["clientId"] == json!("omz-server"))
        .unwrap();
    assert_eq!(ours["webOrigins"], json!([PUBLIC, "+"]));
    off_without_a_domain(state, app).await;
    set_public_url(state, PUBLIC).await.unwrap();
    reconfigure(state).await.unwrap();
    reconfigure(state).await.unwrap();
    assert_eq!(
        realm_rep(state).await["webAuthnPolicyPasswordlessRpId"],
        json!("work.example.com")
    );
    let (_, _, providers) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(providers["passkey"], json!(true));
}

async fn off_without_a_domain(state: &AppState, app: &Router) {
    set_public_url(state, "https://203.0.113.7:7443")
        .await
        .unwrap();
    let rep = realm_rep(state).await;
    assert_eq!(
        rep["webAuthnPolicyPasswordlessPasskeysEnabled"],
        json!(false)
    );
    let stored: Option<String> = settings::get(state.db().unwrap().pool(), PASSKEY_SETTING)
        .await
        .unwrap()
        .flatten();
    assert_eq!(stored, None);
    let (_, _, providers) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(providers["passkey"], json!(false));
    let session = signed_in(app, "grace@example.com", PASSWORD).await;
    let me = security(app, &session).await;
    assert_eq!(
        (&me["passkeys_available"], &me["unavailable_reason"]),
        (&json!(false), &json!("no_domain"))
    );
}

/// Creates a user with an optional password and imported passkeys named `passkeys`.
async fn import_user(
    kc: &Keycloak,
    email: &str,
    password: Option<&str>,
    passkeys: &[&str],
) -> Uuid {
    let mut credentials: Vec<Value> = passkeys
        .iter()
        .enumerate()
        .map(|(n, label)| {
            let data = json!({
                "aaguid": "00000000-0000-0000-0000-000000000000",
                "credentialId": format!("AAE{n}"),
                "credentialPublicKey": "pQECAyYgASFYIA",
                "counter": 0,
                "attestationStatementFormat": "none",
            });
            json!({
                "type": "webauthn-passwordless",
                "userLabel": label,
                "credentialData": data.to_string(),
                "secretData": "{}",
            })
        })
        .collect();
    if let Some(password) = password {
        credentials.push(json!({"type": "password", "value": password, "temporary": false}));
    }
    let body = json!({
        "ifResourceExists": "FAIL",
        "users": [{
            "username": email,
            "email": email,
            "emailVerified": true,
            "firstName": "Test",
            "lastName": "Person",
            "enabled": true,
            "realmRoles": [format!("default-roles-{}", realm())],
            "credentials": credentials,
        }],
    });
    let answer: Value = kc
        .send(
            kc.request(Method::POST, kc.url(&["partialImport"]).unwrap())
                .json(&body),
            "user",
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    answer["results"][0]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

async fn login(app: &Router, body: Value) -> (StatusCode, Value) {
    let (status, _, answer) = call(app, Method::POST, "/api/auth/login", &[], Some(body)).await;
    (status, answer)
}

async fn signed_in(app: &Router, email: &str, password: &str) -> String {
    let (status, answer) = login(app, json!({"email": email, "password": password})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    format!("Bearer {}", answer["session"].as_str().unwrap())
}

async fn security(app: &Router, auth: &str) -> Value {
    let (status, _, body) = call(
        app,
        Method::GET,
        "/api/me/security",
        &[("authorization", auth)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

/// Lists Ada's two passkeys a page at a time, renames one and returns both ids.
async fn list_and_rename(app: &Router, session: &str) -> Vec<String> {
    let auth = [("authorization", session)];
    let me = security(app, session).await;
    assert_eq!(
        (
            &me["password"],
            &me["password_temporary"],
            &me["passkeys_available"]
        ),
        (&json!(true), &json!(false), &json!(true))
    );
    assert_eq!(me["passkeys"].as_array().unwrap().len(), 2);
    let (_, _, first) = call(app, Method::GET, "/api/me/passkeys?limit=1", &auth, None).await;
    assert_eq!(first["items"].as_array().unwrap().len(), 1);
    let cursor = first["next_cursor"].as_str().unwrap();
    let (_, _, second) = call(
        app,
        Method::GET,
        &format!("/api/me/passkeys?limit=1&cursor={cursor}"),
        &auth,
        None,
    )
    .await;
    assert_eq!(second["next_cursor"], Value::Null);
    let ids: Vec<String> = [&first, &second]
        .iter()
        .map(|page| page["items"][0]["id"].as_str().unwrap().to_owned())
        .collect();
    let first_id = ids.first().unwrap();
    let path = format!("/api/me/passkeys/{first_id}");
    let (status, _, renamed) = call(
        app,
        Method::PATCH,
        &path,
        &auth,
        Some(json!({"label": " Work laptop "})),
    )
    .await;
    assert_eq!(
        (status, &renamed["label"]),
        (StatusCode::OK, &json!("Work laptop"))
    );
    let (_, _, all) = call(app, Method::GET, "/api/me/passkeys", &auth, None).await;
    assert!(
        all["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == json!(first_id) && p["label"] == json!("Work laptop"))
    );
    let (status, _, _) = call(
        app,
        Method::PATCH,
        "/api/me/passkeys/nope",
        &auth,
        Some(json!({"label": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    ids
}

/// Drops Ada's password, then one passkey; the last one stays.
async fn passkey_only(app: &Router, session: &str, passkeys: &[String]) {
    let auth = [("authorization", session)];
    let (status, _, _) = call(app, Method::DELETE, "/api/me/password", &auth, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, answer) = login(
        app,
        json!({"email": "ada@example.com", "password": PASSWORD}),
    )
    .await;
    assert_eq!(
        (status, answer["error"]["code"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("invalid_credentials"))
    );
    assert_eq!(security(app, session).await["password"], json!(false));
    let (status, _, _) = call(app, Method::DELETE, "/api/me/password", &auth, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let [first, last] = passkeys else {
        panic!("{passkeys:?}");
    };
    let (status, _, _) = call(
        app,
        Method::DELETE,
        &format!("/api/me/passkeys/{first}"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = call(
        app,
        Method::DELETE,
        &format!("/api/me/passkeys/{last}"),
        &auth,
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("last_credential"))
    );
}

/// A passkey-only account sets a first password from a session, never with an API key;
/// a password change needs the current one.
async fn first_password(state: &AppState, app: &Router, ada: Uuid) {
    let session = format!("Bearer {}", create_session(state, ada).await.unwrap());
    let (status, _, key) = call(
        app,
        Method::POST,
        "/api/keys",
        &[("authorization", &session)],
        Some(json!({"name": "cli", "scopes": ["people:read"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{key}");
    let key = format!("Bearer {}", key["token"].as_str().unwrap());
    let set = |current: Option<&str>, new: &str| Some(json!({"current": current, "new": new}));
    let (status, _, body) = call(
        app,
        Method::POST,
        "/api/me/password",
        &[("authorization", &key)],
        set(None, PASSWORD),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("session_required"))
    );
    let (status, _, _) = call(
        app,
        Method::POST,
        "/api/me/password",
        &[("authorization", &session)],
        set(None, PASSWORD),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    signed_in(app, "ada@example.com", PASSWORD).await;
    let (status, _, body) = call(
        app,
        Method::POST,
        "/api/me/password",
        &[("authorization", &key)],
        set(Some("wrong"), "a new long password"),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("wrong_password"))
    );
    let (status, _, _) = call(
        app,
        Method::POST,
        "/api/me/password",
        &[("authorization", &key)],
        set(Some(PASSWORD), "a new long password"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    signed_in(app, "ada@example.com", "a new long password").await;
}

async fn admin(kc: &Keycloak, app: &Router) -> String {
    let grace = import_user(kc, "grace@example.com", Some(PASSWORD), &[]).await;
    kc.grant_roles(grace, &["admin".to_owned()]).await.unwrap();
    signed_in(app, "grace@example.com", PASSWORD).await
}

/// An admin resets Ada's password to a temporary one, which Ada replaces at sign-in.
async fn admin_reset(kc: &Keycloak, app: &Router, admin: &str, ada: Uuid) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/users/{ada}/password");
    let (status, _, reset) = call(app, Method::POST, &path, &auth, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{reset}");
    assert_eq!(reset["temporary"], json!(true));
    let temporary = reset["password"].as_str().unwrap().to_owned();
    let (_, _, seen) = call(
        app,
        Method::GET,
        &format!("/api/v1/access/users/{ada}/security"),
        &auth,
        None,
    )
    .await;
    assert_eq!(
        (&seen["password"], &seen["password_temporary"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(seen["passkeys"].as_array().unwrap().len(), 1);
    temporary_sign_in(kc, app, ada, &temporary).await;
}

/// Ada signs in with the temporary password by choosing a new one, email in any case.
async fn temporary_sign_in(kc: &Keycloak, app: &Router, ada: Uuid, temporary: &str) {
    let email = "Ada@Example.com";
    let (status, answer) = login(app, json!({"email": email, "password": temporary})).await;
    assert_eq!(
        (status, answer["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("password_change_required"))
    );
    let (status, answer) = login(
        app,
        json!({"email": email, "password": "wrong", "new_password": "x"}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{answer}");
    let (status, answer) = login(
        app,
        json!({"email": email, "password": temporary, "new_password": "chosen by ada"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["user"]["id"], json!(ada));
    let session = signed_in(app, "ada@example.com", "chosen by ada").await;
    assert_eq!(
        security(app, &session).await["password_temporary"],
        json!(false)
    );
    assert_eq!(
        kc.required_actions(ada).await.unwrap(),
        Vec::<String>::new()
    );
}

/// An admin sets a password they chose; only admins reset passwords.
async fn admin_chosen_password(app: &Router, admin: &str, ada: Uuid, session: &str) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/users/{ada}/password");
    let (status, _, reset) = call(
        app,
        Method::POST,
        &path,
        &auth,
        Some(json!({"password": "set by an admin", "temporary": false})),
    )
    .await;
    assert_eq!(
        (status, reset),
        (
            StatusCode::OK,
            json!({"password": null, "temporary": false})
        )
    );
    signed_in(app, "ada@example.com", "set by an admin").await;
    let (status, _, _) = call(
        app,
        Method::POST,
        &format!("/api/v1/access/users/{}/password", Uuid::now_v7()),
        &auth,
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let ada_session = [("authorization", session)];
    let (status, _, _) = call(app, Method::POST, &path, &ada_session, Some(json!({}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// Clearing passkeys keeps a way in: refused for a passkey-only account.
async fn clear_passkeys(kc: &Keycloak, app: &Router, admin: &str, ada: Uuid) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/users/{ada}/passkeys");
    let (status, _, cleared) = call(app, Method::DELETE, &path, &auth, None).await;
    assert_eq!((status, cleared), (StatusCode::OK, json!({"removed": 1})));
    let (_, _, cleared) = call(app, Method::DELETE, &path, &auth, None).await;
    assert_eq!(cleared, json!({"removed": 0}));
    let bob = import_user(kc, "bob@example.com", None, &["Key"]).await;
    let (status, _, body) = call(
        app,
        Method::DELETE,
        &format!("/api/v1/access/users/{bob}/passkeys"),
        &auth,
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("last_credential"))
    );
    assert_eq!(kc.credentials(bob).await.unwrap().len(), 1);
}

/// A temporary password with another pending step cannot be finished over the API.
async fn not_ready(kc: &Keycloak, app: &Router, admin: &str) {
    let carol = import_user(kc, "carol@example.com", Some(PASSWORD), &[]).await;
    kc.edit_user(carol, |rep| {
        rep.insert("requiredActions".to_owned(), json!(["VERIFY_EMAIL"]));
    })
    .await
    .unwrap();
    let (status, answer) = login(
        app,
        json!({"email": "carol@example.com", "password": PASSWORD, "new_password": "x"}),
    )
    .await;
    assert_eq!(
        (status, answer["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("account_not_ready"))
    );
    let (status, _, body) = call(
        app,
        Method::GET,
        &format!("/api/v1/access/users/{carol}/security"),
        &[("authorization", admin)],
        None,
    )
    .await;
    assert_eq!((status, &body["passkeys"]), (StatusCode::OK, &json!([])));
}

/// A Google link shows up as a way in; removing a password leaves other pending steps alone.
async fn linked_and_left_alone(state: &AppState, kc: &Keycloak, app: &Router, admin: &str) {
    let dave = import_user(kc, "dave@example.com", Some(PASSWORD), &["Key"]).await;
    configure_google(
        state,
        Some(GoogleSso {
            client_id: "dave.example".to_owned(),
            client_secret: Secret::new("dummy-secret"),
        }),
    )
    .await
    .unwrap();
    let link = kc
        .url(&["users", &dave.to_string(), "federated-identity", "google"])
        .unwrap();
    let identity =
        json!({"identityProvider": "google", "userId": "g-dave", "userName": "dave@example.com"});
    kc.send(kc.request(Method::POST, link).json(&identity), "user")
        .await
        .unwrap();
    let path = format!("/api/v1/access/users/{dave}/security");
    let (_, _, body) = call(app, Method::GET, &path, &[("authorization", admin)], None).await;
    assert_eq!(body["linked"], json!(["google"]));

    kc.edit_user(dave, |rep| {
        rep.insert(
            "requiredActions".to_owned(),
            json!(["UPDATE_PASSWORD", "VERIFY_EMAIL"]),
        );
    })
    .await
    .unwrap();
    kc.remove_password(dave).await.unwrap();
    assert_eq!(kc.required_actions(dave).await.unwrap(), ["VERIFY_EMAIL"]);
    google_link_is_a_way_in(state, app, admin, dave).await;
}

/// With only a passkey and a Google link left, the link counts while Google sign-in is on.
async fn google_link_is_a_way_in(state: &AppState, app: &Router, admin: &str, dave: Uuid) {
    let clear = format!("/api/v1/access/users/{dave}/passkeys");
    let pool = state.db().unwrap().pool();
    settings::set(pool, GOOGLE_SETTING, &false).await.unwrap();
    let (status, _, _) = call(
        app,
        Method::DELETE,
        &clear,
        &[("authorization", admin)],
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "a link counts only while Google sign-in is on"
    );
    settings::set(pool, GOOGLE_SETTING, &true).await.unwrap();
    let (status, _, body) = call(
        app,
        Method::DELETE,
        &clear,
        &[("authorization", admin)],
        None,
    )
    .await;
    assert_eq!((status, body), (StatusCode::OK, json!({"removed": 1})));
}

/// Keycloak's own page for a URL the server sends the browser to.
async fn keycloak_page(url: &str) -> (StatusCode, String) {
    let base = env::var("OMZ_TEST_KEYCLOAK_URL").unwrap();
    let local = url.replacen(&format!("{PUBLIC}/kc"), base.trim_end_matches('/'), 1);
    let response = reqwest::get(local).await.unwrap();
    let status = response.status();
    (status, response.text().await.unwrap())
}

/// Keycloak accepts the sign-in and registration requests the server builds.
async fn browser_flows(app: &Router, session: &str) {
    let (status, headers, _) = call(app, Method::GET, "/api/auth/passkey/start", &[], None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let (status, page) = keycloak_page(headers[LOCATION].to_str().unwrap()).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(
        page.contains("id=\"webauth\""),
        "passkey sign-in is offered: {page}"
    );
    let (status, _, register) = call(
        app,
        Method::POST,
        "/api/me/passkeys/register",
        &[("authorization", session)],
        Some(json!({"return": "/settings"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{register}");
    let (status, page) = keycloak_page(register["url"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::OK, "{page}");
}

async fn audited(state: &AppState) {
    let actions: Vec<String> =
        sqlx::query_scalar("SELECT action FROM omz.audit_log ORDER BY at, id")
            .fetch_all(state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(
        actions,
        [
            "access.passkey.rename",
            "access.password.remove",
            "access.passkey.delete",
            "access.password.set",
            "access.password.change",
            "access.password.reset",
            "access.password.change",
            "access.password.reset",
            "access.passkeys.clear",
            "access.passkeys.clear",
        ]
    );
}
