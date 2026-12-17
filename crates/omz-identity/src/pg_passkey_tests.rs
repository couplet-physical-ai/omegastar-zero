use axum::body::to_bytes;
use axum::http::header::{LOCATION, SET_COOKIE};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use omz_core::{AppState, Config, settings};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bootstrap::{GOOGLE_SETTING, PASSKEY_SETTING};
use crate::create_session;
use crate::flows::{Outcome, finish};
use crate::kc::Enabled;
use crate::store::{
    Claim, Flow, LoginState, claim_handoff, create_handoff, finish_handoff, save_login_state,
    take_login_state,
};
use crate::testing::{TempDb, app, call, remember, state};

fn domain() -> Config {
    Config {
        domain: Some("work.example.com".into()),
        ..Config::default()
    }
}

async fn passkeys_on(state: &AppState) {
    settings::set(
        state.db().unwrap().pool(),
        PASSKEY_SETTING,
        &Some("work.example.com"),
    )
    .await
    .unwrap();
}

async fn member(state: &AppState) -> (Uuid, String) {
    let person = Uuid::now_v7();
    remember(person, &["member"], Enabled::Yes);
    let session = create_session(state, person).await.unwrap();
    (person, format!("Bearer {session}"))
}

fn query_value(location: &str, key: &str) -> Option<String> {
    let url = reqwest::Url::parse(location).unwrap();
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

#[tokio::test]
async fn without_a_domain_passkeys_are_off_and_say_why() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    let app = app(&state);
    let (_, _, providers) = call(&app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(providers["passkey"], json!(false));
    let (status, headers, _) = call(&app, Method::GET, "/api/auth/passkey/start", &[], None).await;
    assert_eq!(
        (status, headers[LOCATION].to_str().unwrap()),
        (StatusCode::SEE_OTHER, "/?login_error=passkeys_unavailable")
    );
    let (_, session) = member(&state).await;
    let auth = [("authorization", session.as_str())];
    let (status, _, body) = call(
        &app,
        Method::POST,
        "/api/me/passkeys/register",
        &auth,
        Some(json!({})),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("passkeys_unavailable"))
    );
    for (method, code) in [
        ("passkey", "passkeys_unavailable"),
        ("google", "google_unavailable"),
    ] {
        let (status, _, body) = call(
            &app,
            Method::POST,
            "/api/auth/handoff",
            &[],
            Some(json!({"method": method})),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::CONFLICT, Some(code))
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn passkey_sign_in_starts_in_keycloak_and_returns_where_asked() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    passkeys_on(&state).await;
    let app = app(&state);
    let (_, _, providers) = call(&app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(providers["passkey"], json!(true));
    for bad in ["//evil.example.com", "https%3A%2F%2Fevil.example.com"] {
        let uri = format!("/api/auth/passkey/start?return={bad}");
        let (status, _, body) = call(&app, Method::GET, &uri, &[], None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_return")),
            "{bad}"
        );
    }
    let uri = "/api/auth/passkey/start?return=%2Fdocs%3Fx%3D1";
    let (status, headers, _) = call(&app, Method::GET, uri, &[], None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let location = headers[LOCATION].to_str().unwrap();
    assert!(
        location
            .starts_with("https://work.example.com/kc/realms/omz/protocol/openid-connect/auth?")
    );
    assert_eq!(query_value(location, "kc_idp_hint"), None);
    assert_eq!(query_value(location, "prompt").as_deref(), Some("login"));
    assert_eq!(
        query_value(location, "code_challenge_method").as_deref(),
        Some("S256")
    );
    let login_state = query_value(location, "state").unwrap();
    let saved = take_login_state(state.db().unwrap().pool(), &login_state)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        saved.flow,
        Flow::Login {
            return_to: Some("/docs?x=1".to_owned())
        }
    );

    let (_, headers, _) = call(&app, Method::GET, "/api/auth/passkey/start", &[], None).await;
    let login_state = query_value(headers[LOCATION].to_str().unwrap(), "state").unwrap();
    let cancelled = format!("/api/auth/callback?error=access_denied&state={login_state}");
    let (status, headers, _) = call(&app, Method::GET, &cancelled, &[], None).await;
    assert_eq!(
        (status, headers[LOCATION].to_str().unwrap()),
        (StatusCode::SEE_OTHER, "/?login_error=access_denied")
    );
    db.drop().await;
}

#[tokio::test]
async fn registering_a_passkey_uses_the_keycloak_action_for_the_signed_in_person() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    passkeys_on(&state).await;
    let app = app(&state);
    let (status, _, _) = call(
        &app,
        Method::POST,
        "/api/me/passkeys/register",
        &[],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (person, session) = member(&state).await;
    let auth = [("authorization", session.as_str())];
    let (status, _, body) = call(
        &app,
        Method::POST,
        "/api/me/passkeys/register",
        &auth,
        Some(json!({"return": "/settings/security"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let url = body["url"].as_str().unwrap();
    assert_eq!(
        query_value(url, "kc_action").as_deref(),
        Some("webauthn-register-passwordless")
    );
    assert_eq!(
        query_value(url, "login_hint"),
        Some(format!("{}@example.com", person.simple()))
    );
    let login_state = query_value(url, "state").unwrap();
    let saved = take_login_state(state.db().unwrap().pool(), &login_state)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        saved.flow,
        Flow::Register {
            person,
            return_to: Some("/settings/security".to_owned())
        }
    );
    db.drop().await;
}

#[tokio::test]
async fn login_states_keep_their_flow_once() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let pool = state.db().unwrap().pool();
    let flows = [
        Flow::Login { return_to: None },
        Flow::Login {
            return_to: Some("/a".to_owned()),
        },
        Flow::Register {
            person: Uuid::now_v7(),
            return_to: None,
        },
        Flow::Handoff { id: Uuid::now_v7() },
    ];
    for (n, flow) in flows.into_iter().enumerate() {
        let login = LoginState {
            verifier: format!("v{n}"),
            redirect_uri: "https://work.example.com/api/auth/callback".to_owned(),
            flow,
        };
        let key = format!("s{n}");
        save_login_state(pool, &key, &login).await.unwrap();
        assert_eq!(take_login_state(pool, &key).await.unwrap(), Some(login));
        assert_eq!(take_login_state(pool, &key).await.unwrap(), None);
    }
    db.drop().await;
}

async fn text(response: Response) -> (StatusCode, String) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn each_flow_finishes_its_own_way() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    let person = Uuid::now_v7();
    let signed_in = |user, action: Option<&str>| Outcome::SignedIn {
        user,
        action: action.map(str::to_owned),
    };

    let login = Flow::Login {
        return_to: Some("/docs".to_owned()),
    };
    let response = finish(&state, login, signed_in(person, None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(response.headers()[LOCATION], "/docs");
    assert!(
        response.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .starts_with("omz_session=omz_s_")
    );
    let home = finish(
        &state,
        Flow::Login { return_to: None },
        signed_in(person, None),
    )
    .await
    .unwrap();
    assert_eq!(home.headers()[LOCATION], "/");

    db.drop().await;
}

#[tokio::test]
async fn registrations_land_on_the_app_or_a_page() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    let person = Uuid::now_v7();
    let signed_in = |user, action: Option<&str>| Outcome::SignedIn {
        user,
        action: action.map(str::to_owned),
    };
    let register = |return_to: Option<&str>| Flow::Register {
        person,
        return_to: return_to.map(str::to_owned),
    };
    let back = finish(
        &state,
        register(Some("/s")),
        signed_in(person, Some("success")),
    )
    .await
    .unwrap();
    assert_eq!(back.headers()[LOCATION], "/s?passkey=added");
    assert!(back.headers().get(SET_COOKIE).is_none());
    let other = finish(
        &state,
        register(Some("/s")),
        signed_in(Uuid::now_v7(), Some("success")),
    )
    .await
    .unwrap();
    assert_eq!(other.headers()[LOCATION], "/s?passkey=wrong_account");
    let (status, page) = text(
        finish(&state, register(None), signed_in(person, Some("success")))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains("Passkey added"), "{page}");
    let (_, page) = text(
        finish(&state, register(None), Outcome::Failed("x".to_owned()))
            .await
            .unwrap(),
    )
    .await;
    assert!(page.contains("not added"), "{page}");

    db.drop().await;
}

#[tokio::test]
async fn a_handoff_finishes_once_in_the_browser_and_is_claimed_once() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    let person = Uuid::now_v7();
    let signed_in = |user, action: Option<&str>| Outcome::SignedIn {
        user,
        action: action.map(str::to_owned),
    };
    let pool = state.db().unwrap().pool();
    let handoff = create_handoff(pool, "passkey").await.unwrap();
    let (status, page) = text(
        finish(
            &state,
            Flow::Handoff { id: handoff.id },
            Outcome::Failed("x".to_owned()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains("did not finish"), "{page}");
    let (status, page) = text(
        finish(
            &state,
            Flow::Handoff { id: handoff.id },
            signed_in(person, None),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains("You are signed in"), "{page}");
    let (status, _) = text(
        finish(
            &state,
            Flow::Handoff { id: handoff.id },
            signed_in(person, None),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
    assert_eq!(
        claim_handoff(pool, handoff.id, &handoff.poll_token)
            .await
            .unwrap(),
        Claim::Done(person)
    );
    assert_eq!(
        claim_handoff(pool, handoff.id, &handoff.poll_token)
            .await
            .unwrap(),
        Claim::Unknown
    );
    db.drop().await;
}

#[tokio::test]
async fn google_handoffs_go_straight_to_google() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    settings::set(state.db().unwrap().pool(), GOOGLE_SETTING, &true)
        .await
        .unwrap();
    let app = app(&state);
    let (status, _, google) = call(
        &app,
        Method::POST,
        "/api/auth/handoff",
        &[],
        Some(json!({"method": "google"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let open = google["url"]
        .as_str()
        .unwrap()
        .replace("https://work.example.com", "");
    let (_, headers, _) = call(&app, Method::GET, &open, &[], None).await;
    assert_eq!(
        query_value(headers[LOCATION].to_str().unwrap(), "kc_idp_hint").as_deref(),
        Some("google")
    );

    db.drop().await;
}

#[tokio::test]
async fn handoffs_wait_for_the_browser_then_expire() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    passkeys_on(&state).await;
    let app = app(&state);
    let (status, _, body) = call(
        &app,
        Method::POST,
        "/api/auth/handoff",
        &[],
        Some(json!({"method": "email"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, _, handoff) = call(
        &app,
        Method::POST,
        "/api/auth/handoff",
        &[],
        Some(json!({"method": "passkey"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = handoff["id"].as_str().unwrap();
    let poll_token = handoff["poll_token"].as_str().unwrap();
    assert_eq!(
        handoff["url"],
        json!(format!(
            "https://work.example.com/api/auth/handoff/{id}/open"
        ))
    );
    assert!(handoff["expires_at"].is_string());
    let (status, headers, _) = call(
        &app,
        Method::GET,
        &format!("/api/auth/handoff/{id}/open"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let location = headers[LOCATION].to_str().unwrap();
    assert_eq!(query_value(location, "kc_idp_hint"), None);
    let login_state = query_value(location, "state").unwrap();
    let pool = state.db().unwrap().pool();
    let saved = take_login_state(pool, &login_state).await.unwrap().unwrap();
    assert_eq!(
        saved.flow,
        Flow::Handoff {
            id: id.parse().unwrap()
        }
    );

    let claim = format!("/api/auth/handoff/{id}/claim");
    let claim_with = |token: &str| Some(json!({"poll_token": token}));
    let (status, _, body) = call(&app, Method::POST, &claim, &[], claim_with("wrong")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _, body) = call(&app, Method::POST, &claim, &[], claim_with(poll_token)).await;
    assert_eq!(
        (status, body),
        (StatusCode::ACCEPTED, json!({"status": "pending"}))
    );
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT poll_hash FROM omz.access_handoffs WHERE id = $1")
            .bind(id.parse::<Uuid>().unwrap())
            .fetch_one(pool)
            .await
            .unwrap();
    assert_ne!(stored, poll_token.as_bytes());

    db.drop().await;
}

#[tokio::test]
async fn expired_handoffs_are_gone() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(domain(), &db).await;
    passkeys_on(&state).await;
    let app = app(&state);
    let pool = state.db().unwrap().pool();
    let handoff = create_handoff(pool, "passkey").await.unwrap();
    let id = handoff.id.to_string();
    let poll_token = handoff.poll_token.as_str();
    let claim = format!("/api/auth/handoff/{id}/claim");
    let claim_with = |token: &str| Some(json!({"poll_token": token}));
    sqlx::query("UPDATE omz.access_handoffs SET expires_at = now() - interval '1 second'")
        .execute(pool)
        .await
        .unwrap();
    let (status, _, body) = call(&app, Method::POST, &claim, &[], claim_with(poll_token)).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::GONE, Some("handoff_expired"))
    );
    let (status, _, page) = call(
        &app,
        Method::GET,
        &format!("/api/auth/handoff/{id}/open"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
    assert!(page.as_str().unwrap_or_default().contains("expired"));
    assert!(
        !finish_handoff(pool, id.parse().unwrap(), Uuid::now_v7())
            .await
            .unwrap()
    );
    db.drop().await;
}

#[tokio::test]
async fn your_security_endpoints_need_you() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state(Config::default(), &db).await;
    let app = app(&state);
    let id = Uuid::now_v7();
    let calls: [(Method, String, Option<Value>); 7] = [
        (Method::GET, "/api/me/security".to_owned(), None),
        (Method::GET, "/api/me/passkeys".to_owned(), None),
        (
            Method::PATCH,
            format!("/api/me/passkeys/{id}"),
            Some(json!({"label": "x"})),
        ),
        (Method::DELETE, format!("/api/me/passkeys/{id}"), None),
        (
            Method::POST,
            "/api/me/password".to_owned(),
            Some(json!({"new": "x"})),
        ),
        (Method::DELETE, "/api/me/password".to_owned(), None),
        (
            Method::POST,
            "/api/me/passkeys/register".to_owned(),
            Some(json!({})),
        ),
    ];
    for (method, uri, body) in calls {
        let (status, _, _) = call(&app, method, &uri, &[], body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
    }
    let (_, session) = member(&state).await;
    let auth = [("authorization", session.as_str())];
    let invalid = [
        (
            Method::PATCH,
            format!("/api/me/passkeys/{id}"),
            json!({"label": "  "}),
            "invalid_label",
            json!({"label": "Use 1 to 100 characters"}),
        ),
        (
            Method::POST,
            "/api/me/password".to_owned(),
            json!({"new": " "}),
            "invalid_password",
            json!({"new": "A new password is required"}),
        ),
        (
            Method::POST,
            "/api/me/passkeys/register".to_owned(),
            json!({"return": "https://evil.example.com"}),
            "invalid_return",
            Value::Null,
        ),
        (
            Method::POST,
            format!("/api/v1/access/users/{id}/password"),
            json!({"password": ""}),
            "forbidden",
            Value::Null,
        ),
    ];
    for (method, uri, body, code, fields) in invalid {
        let (status, _, answer) = call(&app, method, &uri, &auth, Some(body)).await;
        assert_eq!(answer["error"]["code"], json!(code), "{uri} {status}");
        assert_eq!(answer["error"]["fields"], fields, "{uri}");
    }
    db.drop().await;
}
