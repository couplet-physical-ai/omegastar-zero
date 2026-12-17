use std::env;
use std::io;
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{OriginalUri, Path, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::routing::{any, get, post};
use axum::serve;
use omz_core::auth::setup_authenticator;
use omz_core::config::{Secret, Service};
use omz_core::{Actor, AppState, Config, Db};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio::time::sleep;
use tower::ServiceExt;
use tracing::subscriber::set_default;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::access::{cache_groups_for_test, group_ids};
use crate::spec;

macro_rules! connection_payload {
    ($name:expr, $slug:expr, $description:expr, $base_url:expr, $auth_kind:expr, None) => {
        json!({
            "name": $name,
            "slug": $slug,
            "description": $description,
            "base_url": $base_url,
            "auth_kind": $auth_kind,
            "auth_parameter": null
        })
    };
    ($name:expr, $slug:expr, $description:expr, $base_url:expr, $auth_kind:expr, Some($parameter:expr)) => {
        json!({
            "name": $name,
            "slug": $slug,
            "description": $description,
            "base_url": $base_url,
            "auth_kind": $auth_kind,
            "auth_parameter": $parameter
        })
    };
}

fn operation_ids(doc: &OpenApi) -> Vec<String> {
    doc.paths
        .paths
        .values()
        .flat_map(|path| {
            [
                path.get.as_ref(),
                path.post.as_ref(),
                path.put.as_ref(),
                path.delete.as_ref(),
            ]
        })
        .flatten()
        .filter_map(|operation| operation.operation_id.clone())
        .collect()
}

#[test]
fn module_openapi_lists_supported_connections_operations() {
    let mut actual = operation_ids(&(spec().openapi)());
    actual.sort();
    let mut expected = vec![
        "connections.approvers_list",
        "connections.approvers_set",
        "connections.call_log",
        "connections.create",
        "connections.delete",
        "connections.get",
        "connections.grant_create",
        "connections.grant_revoke",
        "connections.grants_list",
        "connections.list",
        "connections.my_access",
        "connections.proxy",
        "connections.proxy_path",
        "connections.proxy_root",
        "connections.request_access",
        "connections.request_approve",
        "connections.request_deny",
        "connections.request_withdraw",
        "connections.requests_list",
        "connections.secret_set",
        "connections.update",
    ];
    expected.sort_unstable();
    assert_eq!(actual, expected);
}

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
    attached_with_config(url, Config::default()).await
}

async fn attached_with_config(url: &str, config: Config) -> AppState {
    let state = AppState::new(config, vec![spec()], setup_authenticator).unwrap();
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

async fn send_empty(
    state: &AppState,
    actor: Actor,
    method: Method,
    uri: impl Into<String>,
) -> Response<Body> {
    send_with_headers(
        state,
        TestRequest {
            actor,
            method,
            uri: uri.into(),
            payload: None,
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
    (spec().routes)(state.clone())
        .oneshot(request)
        .await
        .unwrap()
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

async fn request_access(
    state: &AppState,
    actor: Actor,
    slug: &str,
    level: &str,
    reason: &str,
) -> Response<Body> {
    send_json(
        state,
        actor,
        Method::POST,
        "/api/v1/connections/requests",
        json!({"connection_slug": slug, "level": level, "reason": reason}),
    )
    .await
}

async fn request_list(state: &AppState, actor: Actor, status: &str) -> Value {
    let response = send_with_headers(
        state,
        TestRequest {
            actor,
            method: Method::GET,
            uri: format!("/api/v1/connections/requests?status={status}"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    page_items(json_response(response).await)
}

/// The `items` of a list response, which is never paged here.
fn page_items(mut page: Value) -> Value {
    assert_eq!(page["next_cursor"], Value::Null, "{page}");
    page["items"].take()
}

async fn create_pending_request(state: &AppState, requester: Actor, slug: &str) -> String {
    for reason in ["", "  "] {
        let response = request_access(state, requester.clone(), slug, "read", reason).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    let oversized_reason = "x".repeat(2001);
    let response = request_access(state, requester.clone(), slug, "read", &oversized_reason).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let maximum_reason = "x".repeat(2000);
    let response = request_access(state, requester, slug, "read", &maximum_reason).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = json_response(response).await;
    assert_eq!(created["status"], "pending");
    assert_eq!(created["reason"].as_str().unwrap().len(), 2000);
    assert_eq!(created["can_decide"], false);
    assert_eq!(created["can_withdraw"], true);
    created["id"].as_str().unwrap().to_owned()
}

async fn assert_pending_request_views(
    state: &AppState,
    requester: Actor,
    direct_approver: Actor,
    group_approver: Actor,
    outsider: Actor,
) {
    let requester_view = request_list(state, requester.clone(), "pending").await;
    assert_eq!(requester_view.as_array().unwrap().len(), 1);
    assert_eq!(requester_view[0]["can_decide"], false);
    assert_eq!(requester_view[0]["can_withdraw"], true);

    let direct_view = request_list(state, direct_approver, "pending").await;
    assert_eq!(direct_view[0]["can_decide"], true);
    assert_eq!(direct_view[0]["can_withdraw"], false);
    let group_view = request_list(state, group_approver, "pending").await;
    assert_eq!(group_view.as_array().unwrap().len(), 1);
    let outsider_view = request_list(state, outsider, "pending").await;
    assert_eq!(outsider_view.as_array().unwrap().len(), 0);

    let invalid_filter = send_empty(
        state,
        requester,
        Method::GET,
        "/api/v1/connections/requests?status=unknown",
    )
    .await;
    assert_eq!(invalid_filter.status(), StatusCode::BAD_REQUEST);
}

async fn approve_request_as_group_member(
    state: &AppState,
    request_id: &str,
    outsider: Actor,
    approver: Actor,
) -> Value {
    let path = format!("/api/v1/connections/requests/{request_id}/approve");
    let response = send_json(
        state,
        outsider,
        Method::POST,
        &path,
        json!({"level": "read", "expires_at": null}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = send_json(
        state,
        approver,
        Method::POST,
        &path,
        json!({"level": "read", "expires_at": null}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    json_response(response).await
}

async fn deny_access_request(state: &AppState, admin: Actor, slug: &str) {
    let response = request_access(state, admin.clone(), slug, "write", "Update files").await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let request_id = json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let response = send_json(
        state,
        admin.clone(),
        Method::POST,
        &format!("/api/v1/connections/requests/{request_id}/deny"),
        json!({}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_response(response).await["status"], "denied");
    assert_eq!(
        request_list(state, admin, "denied")
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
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
    let outsider_id = Uuid::now_v7();
    let group_approver_id = Uuid::now_v7();
    let approver_group = Uuid::now_v7();
    let connection = create_connection(&state, "https://files.example.test", "none").await;
    cache_groups_for_test(requester_id, Vec::new()).await;
    cache_groups_for_test(outsider_id, Vec::new()).await;
    cache_groups_for_test(group_approver_id, vec![approver_group]).await;
    let response = send_json(
        &state,
        admin.clone(),
        Method::PUT,
        &format!("/api/v1/connections/{connection}/approvers"),
        json!({"people": [approver_id], "groups": [approver_group]}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    let requester = user(requester_id, &["connections:read"]);
    let direct_approver = user(approver_id, &["connections:read"]);
    let group_approver = user(group_approver_id, &["connections:read"]);
    let outsider = user(outsider_id, &["connections:read"]);
    let request_id = create_pending_request(&state, requester.clone(), &connection).await;
    assert_pending_request_views(
        &state,
        requester.clone(),
        direct_approver.clone(),
        group_approver.clone(),
        outsider.clone(),
    )
    .await;

    let approval =
        approve_request_as_group_member(&state, &request_id, outsider, group_approver).await;
    assert_eq!(approval["status"], "approved");
    assert_eq!(approval["decided_by"], group_approver_id.to_string());
    let requester_view = request_list(&state, requester, "approved").await;
    assert_eq!(requester_view.as_array().unwrap().len(), 1);
    assert_eq!(requester_view[0]["can_decide"], false);
    assert_eq!(requester_view[0]["can_withdraw"], false);
    assert_eq!(
        requester_view[0]["decided_by"],
        group_approver_id.to_string()
    );
    assert_eq!(
        request_list(&state, direct_approver, "approved").await[0]["can_decide"],
        true
    );
    deny_access_request(&state, admin, &connection).await;

    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn postgres_requesters_withdraw_only_their_own_pending_requests() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let state = attached(&temp.url).await;
    let admin = user(Uuid::now_v7(), &["admin"]);
    let requester_id = Uuid::now_v7();
    cache_groups_for_test(requester_id, Vec::new()).await;
    let connection = create_connection(&state, "https://files.example.test", "none").await;
    let requester = user(requester_id, &["connections:read"]);
    let response = request_access(&state, requester.clone(), &connection, "read", "Reports").await;
    let id = json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let path = format!("/api/v1/connections/requests/{id}");
    let by_admin = send_empty(&state, admin.clone(), Method::DELETE, path.as_str()).await;
    assert_eq!(by_admin.status(), StatusCode::NOT_FOUND);
    let withdrawn = send_empty(&state, requester.clone(), Method::DELETE, path.as_str()).await;
    assert_eq!(withdrawn.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        request_list(&state, admin.clone(), "pending").await,
        json!([])
    );
    let again = send_empty(&state, requester.clone(), Method::DELETE, path.as_str()).await;
    assert_eq!(again.status(), StatusCode::NOT_FOUND);
    let response = request_access(&state, requester.clone(), &connection, "write", "Upload").await;
    let decided = json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let response = send_json(
        &state,
        admin.clone(),
        Method::POST,
        &format!("/api/v1/connections/requests/{decided}/deny"),
        json!({}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let late = send_empty(
        &state,
        requester,
        Method::DELETE,
        format!("/api/v1/connections/requests/{decided}"),
    )
    .await;
    assert_eq!(late.status(), StatusCode::CONFLICT);
    assert_eq!(
        json_response(late).await["error"]["code"],
        "request_already_decided"
    );
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.audit_log WHERE action = 'connections.request.withdraw'",
    )
    .fetch_one(state.db().unwrap().pool())
    .await
    .unwrap();
    assert_eq!(audits, 1);
    drop(state);
    temp.drop().await;
}

async fn start_local_keycloak(group_id: Uuid) -> (String, Arc<AtomicUsize>, JoinHandle<()>) {
    let group_hits = Arc::new(AtomicUsize::new(0));
    let token_route =
        post(|| async { Json(json!({"access_token": "mock-token", "expires_in": 300})) });
    let group_counter = Arc::clone(&group_hits);
    let group_route = get(move |Path(_user_id): Path<String>| {
        let group_counter = Arc::clone(&group_counter);
        async move {
            group_counter.fetch_add(1, Ordering::Relaxed);
            Json(json!([{"id": group_id, "name": "operations", "path": "/operations"}]))
        }
    });
    let router = Router::new()
        .route("/realms/master/protocol/openid-connect/token", token_route)
        .route("/admin/realms/omz/users/{user_id}/groups", group_route);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { serve(listener, router).await.unwrap() });
    (format!("http://{address}"), group_hits, server)
}

#[tokio::test]
async fn group_membership_is_loaded_from_keycloak_and_cached() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let person_id = Uuid::now_v7();
    let group_id = Uuid::now_v7();
    let (keycloak_url, group_hits, server) = start_local_keycloak(group_id).await;
    let config = Config {
        keycloak: Service {
            url: Some(keycloak_url),
            admin_user: Some("mock-admin".to_owned()),
            admin_password: Some(Secret::new("mock-password")),
        },
        ..Config::default()
    };
    let state = attached_with_config(&temp.url, config).await;

    let groups = group_ids(&state, person_id).await.unwrap();
    assert_eq!(groups, [group_id]);
    assert_eq!(group_hits.load(Ordering::Relaxed), 1);
    assert_eq!(group_ids(&state, person_id).await.unwrap(), [group_id]);
    assert_eq!(group_hits.load(Ordering::Relaxed), 1);

    server.abort();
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
            any(
                |State(observed): State<AuthCapture>,
                 OriginalUri(uri): OriginalUri,
                 headers: HeaderMap| async move {
                    observed.lock().await.push(ObservedRequest {
                        headers,
                        uri: uri.to_string(),
                    });
                    let mut response = Response::new(Body::from("upstream-ok"));
                    response
                        .headers_mut()
                        .insert("connection", "x-upstream-hop".parse().unwrap());
                    response
                        .headers_mut()
                        .insert("x-upstream-hop", "discard-me".parse().unwrap());
                    response
                        .headers_mut()
                        .insert("keep-alive", "timeout=5".parse().unwrap());
                    response
                },
            ),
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
    headers.insert("connection", "x-client-hop".parse().unwrap());
    headers.insert("x-client-hop", "discard-me".parse().unwrap());
    headers.insert("keep-alive", "timeout=5".parse().unwrap());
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

async fn proxy_tool_call(
    state: &AppState,
    actor: Actor,
    slug: &str,
    query: &str,
) -> Response<Body> {
    send_json(
        state,
        actor,
        Method::POST,
        &format!("/api/v1/connections/{slug}/proxy-call"),
        json!({"method": "GET", "path": "/v1/items", "query": query}),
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
    assert!(response.headers().get("connection").is_none());
    assert!(response.headers().get("x-upstream-hop").is_none());
    assert!(response.headers().get("keep-alive").is_none());
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(body.as_ref(), b"upstream-ok");
    let observed = last_observed(observed).await;
    assert!(observed.headers.get("connection").is_none());
    assert!(observed.headers.get("x-client-hop").is_none());
    assert!(observed.headers.get("keep-alive").is_none());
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

struct GrantTest<'a> {
    slug: &'a str,
    target_kind: &'a str,
    target_id: Uuid,
    level: &'a str,
}

async fn create_grant(state: &AppState, actor: Actor, grant: GrantTest<'_>) -> Value {
    let response = send_json(
        state,
        actor,
        Method::POST,
        "/api/v1/connections/grants",
        json!({
            "connection_slug": grant.slug,
            "target_kind": grant.target_kind,
            "target_id": grant.target_id,
            "level": grant.level,
            "expires_at": null
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    json_response(response).await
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
            ("POST".to_owned(), 200),
            ("GET".to_owned(), 403),
            ("GET".to_owned(), 200),
            ("GET".to_owned(), 200),
            ("GET".to_owned(), 200),
        ]
    );
    let audited_writes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.audit_log WHERE action = 'connections.proxy.write'",
    )
    .fetch_one(state.db().unwrap().pool())
    .await
    .unwrap();
    assert_eq!(audited_writes, 2);

    let response = send_with_headers(
        state,
        TestRequest {
            actor: user(Uuid::now_v7(), &["admin"]),
            method: Method::GET,
            uri: "/api/v1/connections/call-log".to_owned(),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let calls = page_items(json_response(response).await);
    assert_eq!(calls.as_array().unwrap().len(), 8);
    assert!(calls[0]["created_at"].as_str() >= calls[7]["created_at"].as_str());
}

async fn create_catalogue_summary(state: &AppState, admin: Actor) {
    let response = send_json(
        state,
        admin,
        Method::POST,
        "/api/v1/connections",
        connection_payload!(
            "File service",
            "file-service",
            "Shared files",
            "https://files.example.test",
            "none",
            None
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = json_response(response).await;
    assert_eq!(created["auth_kind"], "none");
    assert_eq!(created["secret_set"], false);
    assert_eq!(created["my_access"], Value::Null);
    assert!(created.get("secret").is_none());
    assert!(Uuid::parse_str(created["id"].as_str().unwrap()).is_ok());
}

async fn update_catalogue_summary(state: &AppState, admin: Actor) {
    let response = send_json(
        state,
        admin,
        Method::PUT,
        "/api/v1/connections/file-service",
        connection_payload!(
            "Files",
            "file-service",
            "Updated description",
            "https://files.example.test",
            "none",
            None
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_response(response).await["name"], "Files");
}

async fn set_and_list_approvers(state: &AppState, admin: Actor, approver_id: Uuid) {
    let response = send_json(
        state,
        admin.clone(),
        Method::PUT,
        "/api/v1/connections/file-service/approvers",
        json!({"people": [approver_id], "groups": []}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let set = page_items(json_response(response).await);
    assert_eq!(set[0]["target_id"], approver_id.to_string());
    let response = send_empty(
        state,
        admin,
        Method::GET,
        "/api/v1/connections/file-service/approvers",
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let listed = page_items(json_response(response).await);
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["target_kind"], "person");
}

async fn setup_admin_connection(state: &AppState, admin: Actor, approver_id: Uuid) {
    create_catalogue_summary(state, admin.clone()).await;
    update_catalogue_summary(state, admin.clone()).await;
    set_and_list_approvers(state, admin, approver_id).await;
}

async fn grant_list(state: &AppState, actor: Actor) -> Value {
    let response = send_empty(
        state,
        actor,
        Method::GET,
        "/api/v1/connections/grants?connection_slug=file-service",
    )
    .await;
    let status = response.status();
    let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    page_items(serde_json::from_slice(&body).unwrap())
}

async fn assert_grant_visibility(
    state: &AppState,
    member_id: Uuid,
    approver_id: Uuid,
    outsider_id: Uuid,
) {
    let member_grants = grant_list(state, user(member_id, &["connections:read"])).await;
    assert_eq!(member_grants.as_array().unwrap().len(), 2);
    assert!(
        member_grants
            .as_array()
            .unwrap()
            .iter()
            .all(|grant| grant["can_revoke"] == false)
    );

    let approver_grants = grant_list(state, user(approver_id, &["connections:read"])).await;
    assert_eq!(approver_grants.as_array().unwrap().len(), 3);
    assert!(
        approver_grants
            .as_array()
            .unwrap()
            .iter()
            .all(|grant| grant["can_revoke"] == true)
    );

    let outsider_grants = grant_list(state, user(outsider_id, &["connections:read"])).await;
    assert_eq!(outsider_grants.as_array().unwrap().len(), 0);
}

async fn assert_catalogue_access(state: &AppState, member: Actor) {
    let catalogue = send_empty(state, member.clone(), Method::GET, "/api/v1/connections").await;
    assert_eq!(catalogue.status(), StatusCode::OK);
    let catalogue = json_response(catalogue).await;
    assert_eq!(catalogue["can_admin"], false);
    assert_eq!(catalogue["items"][0]["auth_kind"], "none");
    assert_eq!(catalogue["items"][0]["my_access"], "write");

    let single = send_empty(
        state,
        member,
        Method::GET,
        "/api/v1/connections/file-service",
    )
    .await;
    assert_eq!(single.status(), StatusCode::OK);
    assert_eq!(json_response(single).await["my_access"], "write");
}

async fn assert_read_only_access(state: &AppState, reader_id: Uuid) {
    let access = send_empty(
        state,
        user(reader_id, &["connections:read"]),
        Method::GET,
        "/api/v1/connections/my-access",
    )
    .await;
    let access = page_items(json_response(access).await);
    assert_eq!(access.as_array().unwrap().len(), 1);
    assert_eq!(access[0]["level"], "read");
    let catalogue = send_empty(
        state,
        user(reader_id, &["connections:read"]),
        Method::GET,
        "/api/v1/connections",
    )
    .await;
    assert_eq!(
        json_response(catalogue).await["items"][0]["my_access"],
        "read"
    );
}

async fn assert_effective_access(state: &AppState, member_id: Uuid) {
    let access = send_empty(
        state,
        user(member_id, &["connections:read"]),
        Method::GET,
        "/api/v1/connections/my-access",
    )
    .await;
    assert_eq!(access.status(), StatusCode::OK);
    let access = page_items(json_response(access).await);
    assert_eq!(access.as_array().unwrap().len(), 1);
    assert_eq!(access[0]["level"], "write");
    assert_catalogue_access(state, user(member_id, &["connections:read"])).await;
}

async fn revoke_test_grants(
    state: &AppState,
    member_id: Uuid,
    approver_id: Uuid,
    grant_ids: &[String],
) {
    let denied = send_empty(
        state,
        user(member_id, &["connections:read"]),
        Method::DELETE,
        format!("/api/v1/connections/grants/{}", grant_ids[1]),
    )
    .await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    for grant_id in grant_ids {
        let revoked = send_empty(
            state,
            user(approver_id, &["connections:read"]),
            Method::DELETE,
            format!("/api/v1/connections/grants/{grant_id}"),
        )
        .await;
        assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
    }
    let access = send_empty(
        state,
        user(member_id, &["connections:read"]),
        Method::GET,
        "/api/v1/connections/my-access",
    )
    .await;
    assert_eq!(
        page_items(json_response(access).await)
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

async fn delete_test_connection(state: &AppState, admin: Actor) {
    let obsolete = create_connection(state, "https://old.example.test", "none").await;
    let deleted = send_empty(
        state,
        admin.clone(),
        Method::DELETE,
        format!("/api/v1/connections/{obsolete}"),
    )
    .await;
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    let missing = send_empty(
        state,
        admin,
        Method::GET,
        format!("/api/v1/connections/{obsolete}"),
    )
    .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn admin_routes_and_grant_views_report_effective_access() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let state = attached(&temp.url).await;
    let admin_id = Uuid::now_v7();
    let admin = user(admin_id, &["admin"]);
    let approver_id = Uuid::now_v7();
    let member_id = Uuid::now_v7();
    let reader_id = Uuid::now_v7();
    let outsider_id = Uuid::now_v7();
    let group_id = Uuid::now_v7();
    cache_groups_for_test(admin_id, Vec::new()).await;
    cache_groups_for_test(approver_id, Vec::new()).await;
    cache_groups_for_test(member_id, vec![group_id]).await;
    cache_groups_for_test(reader_id, Vec::new()).await;
    cache_groups_for_test(outsider_id, Vec::new()).await;

    setup_admin_connection(&state, admin.clone(), approver_id).await;
    let person_grant = create_grant(
        &state,
        admin.clone(),
        GrantTest {
            slug: "file-service",
            target_kind: "person",
            target_id: member_id,
            level: "read",
        },
    )
    .await;
    let group_grant = create_grant(
        &state,
        admin.clone(),
        GrantTest {
            slug: "file-service",
            target_kind: "group",
            target_id: group_id,
            level: "write",
        },
    )
    .await;
    assert_eq!(person_grant["can_revoke"], true);
    let reader_grant = create_grant(
        &state,
        admin.clone(),
        GrantTest {
            slug: "file-service",
            target_kind: "person",
            target_id: reader_id,
            level: "read",
        },
    )
    .await;
    let grant_ids = [
        person_grant["id"].as_str().unwrap().to_owned(),
        group_grant["id"].as_str().unwrap().to_owned(),
        reader_grant["id"].as_str().unwrap().to_owned(),
    ];

    assert_grant_visibility(&state, member_id, approver_id, outsider_id).await;
    assert_effective_access(&state, member_id).await;
    assert_read_only_access(&state, reader_id).await;
    revoke_test_grants(&state, member_id, approver_id, &grant_ids).await;
    delete_test_connection(&state, admin).await;

    drop(state);
    temp.drop().await;
}

async fn assert_secret_storage(state: &AppState, slug: &str) {
    let stored = set_secret(state, slug, "upstream-private-token").await;
    let key: Option<Value> =
        sqlx::query_scalar("SELECT value FROM omz.settings WHERE key = 'connections.secret_key'")
            .fetch_optional(state.db().unwrap().pool())
            .await
            .unwrap();
    assert!(key.is_some());
    assert!(
        !stored
            .windows("upstream-private-token".len())
            .any(|chunk| chunk == b"upstream-private-token")
    );
}

async fn assert_expired_grant_denied(state: &AppState, slug: &str) {
    let expired_id = Uuid::now_v7();
    grant_expired_read(state, slug, expired_id).await;
    cache_groups_for_test(expired_id, Vec::new()).await;
    let response = proxy_get(state, user(expired_id, &["connections:read"]), slug).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

async fn assert_proxy_grant_boundary(
    state: &AppState,
    slug: &str,
    group_id: Uuid,
    observed: &AuthCapture,
) {
    let outsider_id = Uuid::now_v7();
    cache_groups_for_test(outsider_id, Vec::new()).await;
    let denied = proxy_get(state, user(outsider_id, &["connections:read"]), slug).await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let group_member_id = Uuid::now_v7();
    cache_groups_for_test(group_member_id, vec![group_id]).await;
    let allowed = proxy_get(state, user(group_member_id, &["connections:read"]), slug).await;
    assert_eq!(allowed.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(allowed.into_body(), 1024).await.unwrap().as_ref(),
        b"upstream-ok"
    );
    assert!(
        last_observed(observed)
            .await
            .headers
            .get(AUTHORIZATION)
            .is_some()
    );
}

async fn assert_proxy_tool_queries(
    state: &AppState,
    actor: Actor,
    slug: &str,
    observed: &AuthCapture,
) {
    for query in ["item=42", ""] {
        let response = proxy_tool_call(state, actor.clone(), slug, query).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
            b"upstream-ok"
        );
        let expected_uri = if query.is_empty() {
            "/v1/items".to_owned()
        } else {
            format!("/v1/items?{query}")
        };
        assert_eq!(last_observed(observed).await.uri, expected_uri);
    }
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
    assert_secret_storage(&state, &slug).await;
    grant_person_read(&state, &slug, requester_id).await;
    cache_groups_for_test(requester_id, Vec::new()).await;
    let requester = user(requester_id, &["connections:read"]);
    assert_get_injects_secret(&state, requester.clone(), &slug, &observed).await;
    assert_post_denied(&state, requester.clone(), &slug).await;
    assert_expired_grant_denied(&state, &slug).await;

    let group_id = Uuid::now_v7();
    grant_group_write(&state, &slug, group_id).await;
    cache_groups_for_test(requester_id, vec![group_id]).await;
    let response = send_with_headers(
        &state,
        TestRequest {
            actor: requester.clone(),
            method: Method::POST,
            uri: format!("/api/v1/connections/{slug}/proxy/v1/items"),
            payload: None,
            headers: HeaderMap::new(),
        },
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_proxy_grant_boundary(&state, &slug, group_id, &observed).await;
    assert_proxy_tool_queries(&state, requester.clone(), &slug, &observed).await;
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
        ("none-connection", "none", None, ""),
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
        if auth_kind != "none" {
            set_secret(&state, &slug, secret).await;
        }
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
        } else if auth_kind == "query" {
            assert!(request.uri.contains("access_token=query-secret"));
            assert!(request.headers.get(AUTHORIZATION).is_none());
        } else {
            assert!(!request.uri.contains('?'));
            assert!(request.headers.get(AUTHORIZATION).is_none());
        }
    }
    server.abort();
    drop(state);
    temp.drop().await;
}

fn invalid_identity_inputs() -> Vec<Value> {
    let long_name = "n".repeat(201);
    let long_slug = "a".repeat(69);
    let long_description = "d".repeat(4001);
    vec![
        connection_payload!(
            " ",
            "empty-name",
            "",
            "https://files.example.test",
            "none",
            None
        ),
        connection_payload!(
            &long_name,
            "long-name",
            "",
            "https://files.example.test",
            "none",
            None
        ),
        connection_payload!("Files", "", "", "https://files.example.test", "none", None),
        connection_payload!(
            "Files",
            "UpperCase",
            "",
            "https://files.example.test",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            &long_slug,
            "",
            "https://files.example.test",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            "bad_slug",
            "",
            "https://files.example.test",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            "long-description",
            &long_description,
            "https://files.example.test",
            "none",
            None
        ),
    ]
}

fn invalid_url_inputs() -> Vec<Value> {
    vec![
        connection_payload!(
            "Files",
            "ftp-url",
            "",
            "ftp://files.example.test",
            "none",
            None
        ),
        connection_payload!("Files", "missing-host", "", "http://", "none", None),
        connection_payload!(
            "Files",
            "username-url",
            "",
            "https://person@files.example.test",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            "password-url",
            "",
            "https://:secret@files.example.test",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            "query-url",
            "",
            "https://files.example.test?key=value",
            "none",
            None
        ),
        connection_payload!(
            "Files",
            "fragment-url",
            "",
            "https://files.example.test#section",
            "none",
            None
        ),
    ]
}

fn invalid_auth_inputs() -> Vec<Value> {
    vec![
        connection_payload!(
            "Files",
            "bad-header",
            "",
            "https://files.example.test",
            "header",
            Some("Bad Header")
        ),
        connection_payload!(
            "Files",
            "missing-header",
            "",
            "https://files.example.test",
            "header",
            None
        ),
        connection_payload!(
            "Files",
            "missing-query",
            "",
            "https://files.example.test",
            "query",
            None
        ),
        connection_payload!(
            "Files",
            "blank-query",
            "",
            "https://files.example.test",
            "query",
            Some("  ")
        ),
        connection_payload!(
            "Files",
            "extra-auth",
            "",
            "https://files.example.test",
            "none",
            Some("token")
        ),
    ]
}

fn invalid_connection_inputs() -> Vec<Value> {
    [
        invalid_identity_inputs(),
        invalid_url_inputs(),
        invalid_auth_inputs(),
    ]
    .concat()
}

async fn assert_invalid_connection_inputs(state: &AppState, admin: Actor) {
    for (index, input) in invalid_connection_inputs().into_iter().enumerate() {
        let response = send_json(
            state,
            admin.clone(),
            Method::POST,
            "/api/v1/connections",
            input.clone(),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "invalid case {index}: {input}"
        );
    }
}

async fn assert_valid_connection_boundaries(state: &AppState, admin: Actor) {
    let long_name = "n".repeat(200);
    let long_slug = "a".repeat(68);
    let description = "d".repeat(4000);
    let response = send_json(
        state,
        admin.clone(),
        Method::POST,
        "/api/v1/connections",
        connection_payload!(
            &long_name,
            &long_slug,
            &description,
            "https://files.example.test",
            "none",
            None
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let response = send_json(
        state,
        admin,
        Method::POST,
        "/api/v1/connections",
        connection_payload!(
            "Query service",
            "query-service",
            "",
            "https://files.example.test",
            "query",
            Some("access_token")
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn connection_api_validates_metadata_urls_and_auth_parameters() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let state = attached(&temp.url).await;
    let admin_id = Uuid::now_v7();
    cache_groups_for_test(admin_id, Vec::new()).await;
    let admin = user(admin_id, &["admin"]);
    assert_invalid_connection_inputs(&state, admin.clone()).await;
    assert_valid_connection_boundaries(&state, admin).await;
    drop(state);
    temp.drop().await;
}

type Bodies = Arc<Mutex<Vec<Vec<u8>>>>;

/// An upstream that answers the first request on each connection and closes the connection
/// unanswered when a second request arrives on it, like a server whose keep-alive timeout ran out.
async fn start_closing_upstream() -> (String, Bodies, Arc<AtomicUsize>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let bodies: Bodies = Arc::default();
    let connections = Arc::new(AtomicUsize::new(0));
    let (seen, opened) = (Arc::clone(&bodies), Arc::clone(&connections));
    let server = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            opened.fetch_add(1, Ordering::SeqCst);
            let seen = Arc::clone(&seen);
            tokio::spawn(async move {
                let body = read_request(&mut stream).await;
                seen.lock().await.push(body);
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")
                    .await
                    .unwrap();
                read_request(&mut stream).await;
            });
        }
    });
    (format!("http://{address}"), bodies, connections, server)
}

/// Reads one HTTP/1.1 request and returns its body (empty when the peer closes first).
async fn read_request(stream: &mut TcpStream) -> Vec<u8> {
    let mut data = Vec::new();
    let mut chunk = [0_u8; 4096];
    loop {
        if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&data[..end]).to_ascii_lowercase();
            let length: usize = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |value| value.trim().parse().unwrap());
            if data.len() >= end + 4 + length {
                return data[end + 4..end + 4 + length].to_vec();
            }
        }
        let read = stream.read(&mut chunk).await.unwrap_or(0);
        if read == 0 {
            return Vec::new();
        }
        data.extend_from_slice(&chunk[..read]);
    }
}

#[derive(Clone, Default)]
struct LogCapture(Arc<StdMutex<Vec<u8>>>);

impl io::Write for LogCapture {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let mut buffer = self
            .0
            .lock()
            .map_err(|poisoned| io::Error::other(poisoned.to_string()))?;
        buffer.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl LogCapture {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

#[tokio::test]
async fn proxy_retries_once_on_a_kept_alive_connection_the_upstream_closed() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let logs = LogCapture::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _logging = set_default(subscriber);
    let (upstream_url, bodies, connections, server) = start_closing_upstream().await;
    let state = attached(&temp.url).await;
    let slug =
        create_connection_with_auth(&state, &upstream_url, "closing", "query", Some("token")).await;
    set_secret(&state, &slug, "query-secret-value").await;
    let (person, group) = (Uuid::now_v7(), Uuid::now_v7());
    grant_group_write(&state, &slug, group).await;
    cache_groups_for_test(person, vec![group]).await;
    let sent = ["first", "second", "third"];
    for body in sent {
        let response = send_json(
            &state,
            user(person, &["connections:read"]),
            Method::POST,
            &format!("/api/v1/connections/{slug}/proxy/v1/items"),
            json!({"body": body}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{body}");
        assert_eq!(
            to_bytes(response.into_body(), 64).await.unwrap().as_ref(),
            b"ok"
        );
        sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(connections.load(Ordering::SeqCst), 3);
    let expected: Vec<Vec<u8>> = sent
        .iter()
        .map(|body| serde_json::to_vec(&json!({"body": body})).unwrap())
        .collect();
    assert_eq!(*bodies.lock().await, expected);
    let logged = logs.text();
    assert_eq!(logged.matches("retrying once").count(), 2, "{logged}");
    assert!(logged.contains("connection=closing"), "{logged}");
    assert!(logged.contains("method=POST"), "{logged}");
    assert!(logged.contains("error sending request"), "{logged}");
    assert!(!logged.contains("query-secret-value"), "{logged}");
    server.abort();
    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn proxy_reports_a_second_failure_as_a_bad_gateway_and_logs_its_cause() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let logs = LogCapture::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _logging = set_default(subscriber);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let state = attached(&temp.url).await;
    let slug = create_connection(&state, &format!("http://{address}"), "none").await;
    let person = Uuid::now_v7();
    grant_person_read(&state, &slug, person).await;
    cache_groups_for_test(person, Vec::new()).await;
    let response = proxy_get(&state, user(person, &["connections:read"]), &slug).await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        json_response(response).await["error"]["code"],
        "upstream_error"
    );
    let logged = logs.text();
    assert_eq!(logged.matches("retrying once").count(), 1, "{logged}");
    assert_eq!(
        logged.matches("upstream request failed").count(),
        1,
        "{logged}"
    );
    assert!(logged.to_ascii_lowercase().contains("refused"), "{logged}");
    let status: i32 =
        sqlx::query_scalar("SELECT status FROM omz.connections_calls WHERE connection_slug = $1")
            .bind(&slug)
            .fetch_one(state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(status, 502);
    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn proxy_forwards_bodies_up_to_32_mib() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let (upstream_url, _observed, server) = start_local_upstream().await;
    let state = attached(&temp.url).await;
    let slug = create_connection(&state, &upstream_url, "none").await;
    let (person, group) = (Uuid::now_v7(), Uuid::now_v7());
    grant_group_write(&state, &slug, group).await;
    cache_groups_for_test(person, vec![group]).await;
    for (size, expected) in [
        (2 << 20, StatusCode::OK),
        (32 << 20, StatusCode::OK),
        ((32 << 20) + 1, StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let mut request = Request::builder()
            .method(Method::PUT)
            .uri(format!("/api/v1/connections/{slug}/proxy/v1/items"))
            .body(Body::from(vec![b'x'; size]))
            .unwrap();
        request
            .extensions_mut()
            .insert(user(person, &["connections:read"]));
        let response = (spec().routes)(state.clone())
            .oneshot(request)
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{size} bytes");
    }
    server.abort();
    drop(state);
    temp.drop().await;
}

#[tokio::test]
async fn proxy_does_not_retry_once_the_upstream_has_answered() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let logs = LogCapture::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _logging = set_default(subscriber);
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let looping = Router::new().route(
        "/v1/items",
        any(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::FOUND, [("location", "/v1/items")]) }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { serve(listener, looping).await.unwrap() });
    let state = attached(&temp.url).await;
    let slug = create_connection(&state, &format!("http://{address}"), "none").await;
    let person = Uuid::now_v7();
    grant_person_read(&state, &slug, person).await;
    cache_groups_for_test(person, Vec::new()).await;
    let response = proxy_get(&state, user(person, &["connections:read"]), &slug).await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let logged = logs.text();
    assert!(!logged.contains("retrying once"), "{logged}");
    assert!(logged.contains("upstream request failed"), "{logged}");
    assert!(hits.load(Ordering::SeqCst) <= 11);
    server.abort();
    drop(state);
    temp.drop().await;
}

/// A Keycloak that lists `admins` for the `admin` role, `leads` for `connections:admin`,
/// and the members of one group; other groups are unknown.
async fn directory_keycloak(
    admins: Vec<Uuid>,
    leads: Vec<Uuid>,
    group: (Uuid, Vec<Uuid>),
) -> Config {
    let users = |ids: &[Uuid]| -> Value {
        ids.iter()
            .map(|id| json!({"id": id, "email": format!("{id}@example.test"), "enabled": true}))
            .collect()
    };
    let (group_id, members) = group;
    let (admins, leads, members) = (users(&admins), users(&leads), users(&members));
    let router = Router::new()
        .route(
            "/realms/master/protocol/openid-connect/token",
            post(|| async { Json(json!({"access_token": "mock-token", "expires_in": 300})) }),
        )
        .route(
            "/admin/realms/omz/roles/{role}/users",
            get(move |Path(role): Path<String>| {
                let found = if role == "admin" {
                    admins.clone()
                } else {
                    leads.clone()
                };
                async move { Json(found) }
            }),
        )
        .route(
            "/admin/realms/omz/groups/{id}/members",
            get(move |Path(id): Path<Uuid>| {
                let found = (id == group_id).then(|| members.clone());
                async move { found.map(Json).ok_or(StatusCode::NOT_FOUND) }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { serve(listener, router).await.unwrap() });
    Config {
        keycloak: Service {
            url: Some(format!("http://{address}")),
            admin_user: Some("mock-admin".to_owned()),
            admin_password: Some(Secret::new("mock-password")),
        },
        ..Config::default()
    }
}

async fn with_notifications(url: &str, config: Config) -> AppState {
    let state = AppState::new(
        config,
        vec![spec(), omz_notify::spec()],
        setup_authenticator,
    )
    .unwrap();
    state
        .attach_db(Db::connect(url).await.unwrap())
        .await
        .unwrap();
    state
}

/// Every notification so far as (person, kind, title, subtitle, body).
async fn notices(state: &AppState) -> Vec<(Uuid, String, String, Option<String>, String)> {
    sqlx::query_as(
        "SELECT person_id, kind, title, subtitle, body FROM omz.notify_inbox ORDER BY id",
    )
    .fetch_all(state.db().unwrap().pool())
    .await
    .unwrap()
}

#[tokio::test]
async fn requests_without_approvers_go_to_the_admins() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let (ada, carl, mara) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let config = directory_keycloak(
        vec![ada, mara],
        vec![ada, carl],
        (Uuid::now_v7(), Vec::new()),
    )
    .await;
    let state = with_notifications(&temp.url, config).await;
    let slug = create_connection(&state, "https://files.example.test", "none").await;
    let response = request_access(
        &state,
        user(mara, &["connections:read"]),
        &slug,
        "read",
        "Quarterly report",
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let request_id = json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut people: Vec<Uuid> = notices(&state).await.iter().map(|row| row.0).collect();
    people.sort_unstable();
    let mut expected = vec![ada, carl];
    expected.sort_unstable();
    assert_eq!(people, expected);
    let (_, kind, title, subtitle, body) = notices(&state).await.remove(0);
    assert_eq!(
        (
            kind.as_str(),
            title.as_str(),
            subtitle.as_deref(),
            body.as_str()
        ),
        (
            "connections.request",
            "Someone asks for access",
            Some("files service · read access"),
            "Quarterly report"
        )
    );
    let data: Value = sqlx::query_scalar("SELECT data FROM omz.notify_inbox LIMIT 1")
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap();
    assert_eq!(
        data,
        json!({"request_id": request_id, "connection": slug, "level": "read"})
    );
    drop(state);
    let unreachable = with_notifications(&temp.url, Config::default()).await;
    let response = request_access(
        &unreachable,
        user(mara, &["connections:read"]),
        &slug,
        "read",
        "Again",
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(notices(&unreachable).await.len(), 2);
    drop(unreachable);
    temp.drop().await;
}

async fn new_request(state: &AppState, actor: Actor, slug: &str, reason: &str) -> String {
    let response = request_access(state, actor, slug, "write", reason).await;
    json_response(response).await["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn notified(state: &AppState) -> Vec<Uuid> {
    let mut people: Vec<Uuid> = notices(state).await.iter().map(|row| row.0).collect();
    people.sort_unstable();
    people
}

#[tokio::test]
async fn approvers_hear_of_requests_and_requesters_of_decisions() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let (ada, lead, member, mara) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let team = Uuid::now_v7();
    let config = directory_keycloak(vec![ada], Vec::new(), (team, vec![member, mara])).await;
    let state = with_notifications(&temp.url, config).await;
    let slug = create_connection(&state, "https://files.example.test", "none").await;
    let admin = user(ada, &["admin"]);
    let path = format!("/api/v1/connections/{slug}/approvers");
    let body = json!({"people": [lead, mara], "groups": [team]});
    assert_eq!(
        send_json(&state, admin.clone(), Method::PUT, &path, body)
            .await
            .status(),
        StatusCode::OK
    );
    let requester = user(mara, &["connections:read"]);
    let id = new_request(&state, requester.clone(), &slug, "Uploads").await;
    let mut expected = vec![lead, member];
    expected.sort_unstable();
    assert_eq!(notified(&state).await, expected);
    let approve = format!("/api/v1/connections/requests/{id}/approve");
    let approved = send_json(
        &state,
        admin.clone(),
        Method::POST,
        &approve,
        json!({"level": "read"}),
    )
    .await;
    assert_eq!(approved.status(), StatusCode::OK);
    let last = notices(&state).await.pop().unwrap();
    let body = "Someone approved your read access.";
    assert_eq!(
        last,
        (
            mara,
            "connections.approved".into(),
            "Access to files service approved".into(),
            None,
            body.into()
        )
    );
    let second = new_request(&state, requester, &slug, "More").await;
    cache_groups_for_test(lead, Vec::new()).await;
    let deny = format!("/api/v1/connections/requests/{second}/deny");
    assert_eq!(
        send_empty(
            &state,
            user(lead, &["connections:read"]),
            Method::POST,
            deny
        )
        .await
        .status(),
        StatusCode::OK
    );
    let last = notices(&state).await.pop().unwrap();
    assert_eq!(
        (last.0, last.1.as_str(), last.2.as_str()),
        (mara, "connections.denied", "Access to files service denied")
    );
    let own = new_request(&state, admin.clone(), &slug, "Mine").await;
    let before = notices(&state).await.len();
    let deny_own = format!("/api/v1/connections/requests/{own}/deny");
    assert_eq!(
        send_empty(&state, admin, Method::POST, deny_own)
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(notices(&state).await.len(), before);
    drop(state);
    temp.drop().await;
}
