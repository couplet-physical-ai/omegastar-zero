use std::env;
use std::str::FromStr;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{OriginalUri, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::routing::get;
use axum::serve;
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

use crate::access::cache_groups_for_test;
use crate::api;
use crate::spec;

struct TempDb {
    admin: PgPool,
    name: String,
    url: String,
}

impl TempDb {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_conn_{}", Uuid::now_v7().simple());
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
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

async fn attached(url: &str) -> AppState {
    let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(url).await.unwrap())
        .await
        .unwrap();
    state
}

fn user(id: Uuid, roles: &[&str]) -> Actor {
    Actor::User {
        id,
        email: format!("{id}@example.test"),
        roles: roles.iter().map(|role| (*role).to_owned()).collect(),
    }
}

struct TestRequest {
    actor: Actor,
    method: Method,
    uri: String,
    payload: Option<Value>,
    headers: HeaderMap,
}

async fn send_json(
    state: &AppState,
    actor: Actor,
    method: Method,
    uri: &str,
    payload: Value,
) -> Response<Body> {
    send_with_headers(
        state,
        TestRequest {
            actor,
            method,
            uri: uri.to_owned(),
            payload: Some(payload),
            headers: HeaderMap::new(),
        },
    )
    .await
}

async fn send_with_headers(state: &AppState, test: TestRequest) -> Response<Body> {
    let mut builder = Request::builder().method(test.method).uri(test.uri);
    if test.payload.is_some() {
        builder = builder.header(CONTENT_TYPE, "application/json");
    }
    let body = test.payload.map_or_else(Body::empty, |value| {
        Body::from(serde_json::to_vec(&value).unwrap())
    });
    let mut request = builder.body(body).unwrap();
    request.headers_mut().extend(test.headers);
    request.extensions_mut().insert(test.actor);
    api::routes(state.clone()).oneshot(request).await.unwrap()
}

async fn json_response(response: Response<Body>) -> Value {
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn create_connection(state: &AppState, base_url: &str, auth_kind: &str) -> String {
    create_connection_with_auth(state, base_url, "files", auth_kind, None).await
}

async fn create_connection_with_auth(
    state: &AppState,
    base_url: &str,
    slug: &str,
    auth_kind: &str,
    auth_parameter: Option<&str>,
) -> String {
    let admin_id = Uuid::now_v7();
    cache_groups_for_test(admin_id, Vec::new()).await;
    let admin = user(admin_id, &["admin"]);
    let response = send_json(
        state,
        admin,
        Method::POST,
        "/api/v1/connections",
        json!({
            "name": format!("{slug} service"),
            "slug": slug,
            "description": "Shared files",
            "base_url": base_url,
            "auth_kind": auth_kind,
            "auth_parameter": auth_parameter
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    json_response(response).await["slug"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn postgres_request_lifecycle_approves_and_denies_access() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let state = attached(&temp.url).await;
    let admin = user(Uuid::now_v7(), &["admin"]);
    let approver_id = Uuid::now_v7();
    let requester_id = Uuid::now_v7();
    let connection = create_connection(&state, "https://files.example.test", "none").await;

    let response = send_json(
        &state,
        admin.clone(),
        Method::PUT,
        &format!("/api/v1/connections/{connection}/approvers"),
        json!({"people": [approver_id], "groups": []}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    let requester = user(requester_id, &["connections:read"]);
    let response = send_json(
        &state,
        requester,
        Method::POST,
        "/api/v1/connections/requests",
        json!({"connection_slug": connection, "level": "read", "reason": "Read a file"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = json_response(response).await;
    assert_eq!(created["status"], "pending");
    assert_eq!(created["reason"], "Read a file");
    let request_id = created["id"].as_str().unwrap().to_owned();

    let approver = user(approver_id, &["connections:read"]);
    let response = send_json(
        &state,
        approver.clone(),
        Method::POST,
        &format!("/api/v1/connections/requests/{request_id}/approve"),
        json!({"level": "read", "expires_at": null}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let approval = json_response(response).await;
    assert_eq!(approval["status"], "approved");
    assert_eq!(approval["decided_by"], approver_id.to_string());

    cache_groups_for_test(requester_id, Vec::new()).await;
    let response = send_json(
        &state,
        admin.clone(),
        Method::POST,
        "/api/v1/connections/requests",
        json!({"connection_slug": connection, "level": "write", "reason": "Update files"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let denied_id = json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let response = send_json(
        &state,
        admin,
        Method::POST,
        &format!("/api/v1/connections/requests/{denied_id}/deny"),
        json!({}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_response(response).await["status"], "denied");

    drop(state);
    temp.drop().await;
}

#[derive(Debug, Clone)]
struct ObservedRequest {
    headers: HeaderMap,
    uri: String,
}

type AuthCapture = Arc<Mutex<Vec<ObservedRequest>>>;

async fn start_local_upstream() -> (String, AuthCapture, JoinHandle<()>) {
    let observed = Arc::new(Mutex::new(Vec::new()));
    let upstream_state = Arc::clone(&observed);
    let upstream = Router::new()
        .route(
            "/v1/items",
            get(
                |State(observed): State<AuthCapture>,
                 OriginalUri(uri): OriginalUri,
                 headers: HeaderMap| async move {
                    observed.lock().await.push(ObservedRequest {
                        headers,
                        uri: uri.to_string(),
                    });
                    "upstream-ok"
                },
            )
            .post(|| async { "upstream-ok" }),
        )
        .with_state(upstream_state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { serve(listener, upstream).await.unwrap() });
    (format!("http://{address}"), observed, server)
}

async fn set_secret(state: &AppState, slug: &str, secret: &str) -> Vec<u8> {
    let response = send_json(
        state,
        user(Uuid::now_v7(), &["admin"]),
        Method::PUT,
        &format!("/api/v1/connections/{slug}/secret"),
        json!({"secret": secret}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    sqlx::query_scalar("SELECT secret_ciphertext FROM omz.connections WHERE slug = $1")
        .bind(slug)
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap()
}

async fn grant_person_read(state: &AppState, slug: &str, person_id: Uuid) {
    let response = send_json(
        state,
        user(Uuid::now_v7(), &["admin"]),
        Method::POST,
        "/api/v1/connections/grants",
        json!({
            "connection_slug": slug,
            "target_kind": "person",
            "target_id": person_id,
            "level": "read",
            "expires_at": null
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
}

async fn grant_expired_read(state: &AppState, slug: &str, person_id: Uuid) {
    let response = send_json(
        state,
        user(Uuid::now_v7(), &["admin"]),
        Method::POST,
        "/api/v1/connections/grants",
        json!({
            "connection_slug": slug,
            "target_kind": "person",
            "target_id": person_id,
            "level": "read",
            "expires_at": "2000-01-01T00:00:00Z"
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
}

async fn grant_group_write(state: &AppState, slug: &str, group_id: Uuid) {
    let response = send_json(
        state,
        user(Uuid::now_v7(), &["admin"]),
        Method::POST,
        "/api/v1/connections/grants",
        json!({
            "connection_slug": slug,
            "target_kind": "group",
            "target_id": group_id,
            "level": "write",
            "expires_at": null
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
}

async fn proxy_get(state: &AppState, actor: Actor, slug: &str) -> Response<Body> {
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, "Bearer client-api-key".parse().unwrap());
    send_with_headers(
        state,
        TestRequest {
            actor,
            method: Method::GET,
            uri: format!("/api/v1/connections/{slug}/proxy/v1/items"),
            payload: None,
            headers,
        },
    )
    .await
}

async fn last_observed(observed: &AuthCapture) -> ObservedRequest {
    observed.lock().await.last().unwrap().clone()
}

async fn assert_get_injects_secret(
    state: &AppState,
    actor: Actor,
    slug: &str,
    observed: &AuthCapture,
) {
    let response = proxy_get(state, actor, slug).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(body.as_ref(), b"upstream-ok");
    let observed = last_observed(observed).await;
    assert_eq!(
        observed
            .headers
            .get(AUTHORIZATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "Bearer upstream-private-token"
    );
}

async fn assert_post_denied(state: &AppState, actor: Actor, slug: &str) {
    let response = send_with_headers(
        state,
        TestRequest {
            actor,
            method: Method::POST,
            uri: format!("/api/v1/connections/{slug}/proxy/v1/items"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

async fn assert_call_log(state: &AppState) {
    let logged: Vec<(String, i32)> =
        sqlx::query_as("SELECT method, status FROM omz.connections_calls ORDER BY created_at")
            .fetch_all(state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(
        logged,
        [
            ("GET".to_owned(), 200),
            ("POST".to_owned(), 403),
            ("GET".to_owned(), 403),
            ("POST".to_owned(), 200)
        ]
    );
}

#[tokio::test]
async fn proxy_checks_grants_and_injects_an_unreturned_credential() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let (upstream_url, observed, server) = start_local_upstream().await;
    let state = attached(&temp.url).await;
    let requester_id = Uuid::now_v7();
    let slug = create_connection(&state, &upstream_url, "bearer").await;
    let stored = set_secret(&state, &slug, "upstream-private-token").await;
    assert!(
        !stored
            .windows("upstream-private-token".len())
            .any(|chunk| chunk == b"upstream-private-token")
    );
    grant_person_read(&state, &slug, requester_id).await;
    cache_groups_for_test(requester_id, Vec::new()).await;
    let requester = user(requester_id, &["connections:read"]);
    assert_get_injects_secret(&state, requester.clone(), &slug, &observed).await;
    assert_post_denied(&state, requester.clone(), &slug).await;
    let expired_id = Uuid::now_v7();
    grant_expired_read(&state, &slug, expired_id).await;
    cache_groups_for_test(expired_id, Vec::new()).await;
    let response = send_with_headers(
        &state,
        TestRequest {
            actor: user(expired_id, &["connections:read"]),
            method: Method::GET,
            uri: format!("/api/v1/connections/{slug}/proxy/v1/items"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let group_id = Uuid::now_v7();
    grant_group_write(&state, &slug, group_id).await;
    cache_groups_for_test(requester_id, vec![group_id]).await;
    let response = send_with_headers(
        &state,
        TestRequest {
            actor: requester,
            method: Method::POST,
            uri: format!("/api/v1/connections/{slug}/proxy/v1/items"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_call_log(&state).await;

    let response = send_with_headers(
        &state,
        TestRequest {
            actor: user(requester_id, &["connections:read"]),
            method: Method::GET,
            uri: format!("/api/v1/connections/{slug}/proxy/%2e%2e/secrets"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    server.abort();
    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn proxy_injects_header_basic_and_query_credentials() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let (upstream_url, observed, server) = start_local_upstream().await;
    let state = attached(&temp.url).await;
    let requester_id = Uuid::now_v7();
    let requester = user(requester_id, &["connections:read"]);
    cache_groups_for_test(requester_id, Vec::new()).await;
    let cases = [
        (
            "header-connection",
            "header",
            Some("X-Service-Key"),
            "header-secret",
        ),
        ("basic-connection", "basic", None, "username:password"),
        (
            "query-connection",
            "query",
            Some("access_token"),
            "query-secret",
        ),
    ];
    for (connection_slug, auth_kind, auth_parameter, secret) in cases {
        let slug = create_connection_with_auth(
            &state,
            &upstream_url,
            connection_slug,
            auth_kind,
            auth_parameter,
        )
        .await;
        set_secret(&state, &slug, secret).await;
        grant_person_read(&state, &slug, requester_id).await;
        let response = proxy_get(&state, requester.clone(), &slug).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(body.as_ref(), b"upstream-ok");
        let request = last_observed(&observed).await;
        if auth_kind == "header" {
            assert_eq!(
                request
                    .headers
                    .get("x-service-key")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                secret
            );
            assert!(request.headers.get(AUTHORIZATION).is_none());
        } else if auth_kind == "basic" {
            assert_eq!(
                request
                    .headers
                    .get(AUTHORIZATION)
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "Basic dXNlcm5hbWU6cGFzc3dvcmQ="
            );
        } else {
            assert!(request.uri.contains("access_token=query-secret"));
            assert!(request.headers.get(AUTHORIZATION).is_none());
        }
    }
    server.abort();
    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn connection_api_rejects_invalid_names_urls_and_auth_parameters() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let state = attached(&temp.url).await;
    let admin = user(Uuid::now_v7(), &["admin"]);
    let cases = [
        json!({
            "name": "Files",
            "slug": "UpperCase",
            "description": "",
            "base_url": "https://files.example.test",
            "auth_kind": "none",
            "auth_parameter": null
        }),
        json!({
            "name": "Files",
            "slug": "files-private-url",
            "description": "",
            "base_url": "https://person:secret@files.example.test",
            "auth_kind": "none",
            "auth_parameter": null
        }),
        json!({
            "name": "Files",
            "slug": "files-bad-header",
            "description": "",
            "base_url": "https://files.example.test",
            "auth_kind": "header",
            "auth_parameter": "Bad Header"
        }),
    ];
    for input in cases {
        let response = send_json(
            &state,
            admin.clone(),
            Method::POST,
            "/api/v1/connections",
            input,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    drop(state);
    temp.drop().await;
}
