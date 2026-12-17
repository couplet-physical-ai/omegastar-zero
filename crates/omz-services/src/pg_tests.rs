//! Against PostgreSQL (`OMZ_TEST_DATABASE_URL`), a fake Keycloak and a fake service on local ports.
//! Each test makes its own database and skips when the variable is not set.

use std::collections::BTreeMap;
use std::fs as std_fs;
use std::net::{SocketAddr, TcpListener as StdListener};
use std::path::Path as FsPath;
use std::process::Command as Process;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use std::{env, io};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Path, Request, State as AxumState};
use axum::http::{HeaderMap, Request as HttpRequest, StatusCode};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, serve};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::Stream;
use futures_util::stream::poll_fn;
use hyper::upgrade;
use hyper_util::rt::TokioIo;
use omz_core::config::Service;
use omz_core::{Actor, AppState, AuthFuture, Config, Db, ModuleState, audit, module, settings};
use omz_identity::kc::{REALM_SETTING, SECRET_SETTING};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Builder as RuntimeBuilder;
use tokio::sync::mpsc::{Receiver, channel};
use tokio::time::{Instant, sleep, timeout};
use tower::ServiceExt;
use uuid::Uuid;

use crate::backup::is_backup_of;
use crate::crypto::{decrypt, encrypt};
use crate::database::{Access, provision, purge, role_name, server_url, service_url};
use crate::engines::{self, Engine as ModuleEngine, EngineFuture, OwnBackup};
use crate::install::{self, InstallBody, Purge, pick_port};
use crate::manifest::{Manifest, Ui};
use crate::store::{self, Source, Status};
use crate::token::signer;
use crate::{AgentCall, events, runtime};

/// A database of its own for one test.
/// `drop().await` removes it with the module roles made in it.
/// When a test panics first, `Drop` does it.
/// So failing tests and mutation runs leave nothing behind on the PostgreSQL server.
struct TempDb {
    admin: PgPool,
    base: String,
    name: String,
    url: String,
    removed: bool,
}

/// Drops `name` and every role a test made for it.
/// Module roles carry the database's tag, and the shared-credentials test adds `<name>_plain`.
async fn remove_database(admin: &PgPool, name: &str) -> Result<(), sqlx::Error> {
    let engines: Vec<String> =
        sqlx::query_scalar("SELECT datname::text FROM pg_database WHERE starts_with(datname, $1)")
            .bind(format!("{name}_"))
            .fetch_all(admin)
            .await?;
    for database in engines.iter().map(String::as_str).chain([name]) {
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS {database} WITH (FORCE)"
        )))
        .execute(admin)
        .await?;
    }
    let tag = role_name("x", name).replacen("omz_svc_x", "", 1);
    let roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
         WHERE (starts_with(rolname, 'omz_svc_') AND right(rolname, 7) = $1) OR rolname = $2",
    )
    .bind(&tag)
    .bind(format!("{name}_plain"))
    .fetch_all(admin)
    .await?;
    for role in roles {
        sqlx::query(AssertSqlSafe(format!("DROP ROLE IF EXISTS {role}")))
            .execute(admin)
            .await?;
    }
    Ok(())
}

impl Drop for TempDb {
    fn drop(&mut self) {
        if self.removed {
            return;
        }
        let (base, name) = (self.base.clone(), self.name.clone());
        // The test's runtime may be unwinding, so the cleanup gets a thread and a runtime of its own.
        let cleanup = thread::spawn(move || {
            let Ok(runtime) = RuntimeBuilder::new_current_thread().enable_all().build() else {
                return;
            };
            runtime.block_on(async move {
                if let Ok(admin) = PgPool::connect(&base).await {
                    if let Err(error) = remove_database(&admin, &name).await {
                        eprintln!("left {name} behind: {error}");
                    }
                    admin.close().await;
                }
            });
        });
        if cleanup.join().is_err() {
            eprintln!("the cleanup of {} stopped", self.name);
        }
    }
}

impl TempDb {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_ts_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        Some(Self {
            admin,
            base,
            name,
            url: url.to_string(),
            removed: false,
        })
    }

    async fn drop(mut self) {
        remove_database(&self.admin, &self.name).await.unwrap();
        self.removed = true;
    }
}

async fn listen(router: Router) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { serve(listener, router).await.unwrap() });
    port
}

const ADA: Uuid = Uuid::from_u128(0xada);

/// A Keycloak that knows Ada, and nothing about roles or users beyond her.
async fn fake_keycloak() -> String {
    let router = Router::new()
        .route(
            "/kc/realms/r/protocol/openid-connect/token",
            post(|| async { Json(json!({"access_token": "t", "expires_in": 300})) }),
        )
        .route(
            "/kc/admin/realms/r/users/{id}",
            get(|Path(id): Path<Uuid>| async move {
                Json(json!({"id": id, "email": "ada@example.com", "firstName": "Ada", "lastName": "Lovelace", "enabled": true}))
            }),
        )
        .route(
            "/kc/admin/realms/r/users/{id}/role-mappings/realm/composite",
            get(|| async { Json(json!([{"name": "member"}])) }),
        );
    format!("http://127.0.0.1:{}/kc", listen(router).await)
}

/// `Bearer user:<roles>` signs in Ada with those roles, `Bearer key:<scopes>` as her API key.
fn authenticate<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
    let value = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    let list = |text: &str| -> Vec<String> {
        text.split(',')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let actor = if let Some(roles) = value.strip_prefix("user:") {
        Actor::User {
            id: ADA,
            email: "ada@example.com".into(),
            roles: list(roles),
        }
    } else if let Some(scopes) = value.strip_prefix("key:") {
        Actor::ApiKey {
            key_id: Uuid::from_u128(0x6e7),
            owner: ADA,
            scopes: list(scopes),
        }
    } else {
        Actor::Anonymous
    };
    Box::pin(async move { Ok(actor) })
}

async fn put_actor(
    AxumState(state): AxumState<AppState>,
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

struct Harness {
    temp: TempDb,
    state: AppState,
    app: Router,
    data: tempfile::TempDir,
}

async fn harness() -> Option<Harness> {
    let temp = TempDb::create().await?;
    let url = temp.url.clone();
    Some(harness_on(temp, &url).await)
}

/// The harness on `temp`, connected as `url`, which may name another user.
async fn harness_on(temp: TempDb, url: &str) -> Harness {
    let data = tempfile::tempdir().unwrap();
    let config = Config {
        keycloak: Service {
            url: Some(fake_keycloak().await),
            ..Service::default()
        },
        data_dir: data.path().to_owned(),
        ..Config::default()
    };
    let specs = vec![crate::spec(), omz_platform::spec()];
    let state = AppState::new(config, specs, authenticate).unwrap();
    state
        .attach_db(Db::connect(url).await.unwrap())
        .await
        .unwrap();
    let pool = state.db().unwrap().pool();
    settings::set(pool, REALM_SETTING, &"r").await.unwrap();
    settings::set(pool, SECRET_SETTING, &"s").await.unwrap();
    let app = (crate::spec().routes)(state.clone())
        .route("/api/{*rest}", any(crate::proxy).with_state(state.clone()))
        .layer(from_fn_with_state(state.clone(), put_actor));
    Harness {
        temp,
        state,
        app,
        data,
    }
}

/// What the fake service saw of the last request to `/api/v1/<id>/echo`.
type Seen = Arc<Mutex<Vec<Value>>>;

/// A service with an echo route, a public route, a slow event stream, an upgrade that echoes bytes,
/// its UI files, its `OpenAPI` document and an event webhook.
async fn fake_service(id: &str, seen: Seen) -> u16 {
    let prefix = format!("/api/v1/{id}");
    let echo = |seen: Seen| {
        move |request: Request| async move {
            let headers: BTreeMap<String, String> = request
                .headers()
                .iter()
                .map(|(k, v)| {
                    (
                        k.as_str().to_owned(),
                        v.to_str().unwrap_or_default().to_owned(),
                    )
                })
                .collect();
            let body = json!({"path": request.uri().to_string(), "headers": headers});
            seen.lock().unwrap().push(body.clone());
            Json(body)
        }
    };
    let doc = json!({
        "openapi": "3.0.3",
        "info": {"title": "svc", "version": "1"},
        "paths": {
            format!("{prefix}/echo"): {"get": {"operationId": format!("{id}.echo"), "summary": "Echo",
                "responses": {"200": {"description": "ok"}}}},
            "/healthz": {"get": {"operationId": "health", "responses": {"200": {"description": "ok"}}}}
        }
    });
    let plugin = json!({
        "version": "1.0.0",
        "remote": {"name": "svc"},
        "exposes": {"./Page": {"kind": "page"}},
        "contributes": {"pages": [{"id": "main", "title": "Main", "component": "./Page"}]}
    });
    let router = Router::new()
        .route(&format!("{prefix}/echo"), any(echo(Arc::clone(&seen))))
        .route(
            &format!("{prefix}/public/ping"),
            any(echo(Arc::clone(&seen))),
        )
        .route("/ui/{*rest}", any(echo(Arc::clone(&seen))))
        .route(
            "/omz/events",
            post(move |Json(event): Json<Value>| {
                let seen = Arc::clone(&seen);
                async move {
                    seen.lock().unwrap().push(event);
                    StatusCode::NO_CONTENT
                }
            }),
        )
        .route(&format!("{prefix}/stream"), get(stream))
        .route(&format!("{prefix}/upgrade"), get(upgrade))
        .route("/healthz", get(|| async { "ok" }))
        .route(
            "/ui/text/omegastar-plugin.json",
            get(|| async { "not json" }),
        )
        .route("/openapi.json", get(move || async move { Json(doc) }))
        .route(
            "/ui/omegastar-plugin.json",
            get(move || async move { Json(plugin) }),
        );
    listen(router).await
}

/// One event at once, the second after five seconds.
async fn stream() -> Response {
    let (sender, receiver) = channel::<Result<String, io::Error>>(2);
    tokio::spawn(async move {
        sender.send(Ok("data: one\n\n".into())).await.unwrap();
        sleep(Duration::from_secs(5)).await;
        let _closed = sender.send(Ok("data: two\n\n".into())).await;
    });
    let body = Body::from_stream(tokio_stream_from(receiver));
    ([("content-type", "text/event-stream")], body).into_response()
}

fn tokio_stream_from(
    mut receiver: Receiver<Result<String, io::Error>>,
) -> impl Stream<Item = Result<String, io::Error>> {
    poll_fn(move |cx| receiver.poll_recv(cx))
}

/// Answers `101` and echoes every byte back in upper case.
async fn upgrade(mut request: Request) -> Response {
    let upgraded = upgrade::on(&mut request);
    tokio::spawn(async move {
        let mut io = TokioIo::new(upgraded.await.unwrap());
        let mut buffer = [0_u8; 64];
        let read = io.read(&mut buffer).await.unwrap();
        let loud = buffer[..read].to_ascii_uppercase();
        io.write_all(&loud).await.unwrap();
    });
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header("connection", "upgrade")
        .header("upgrade", "echo")
        .body(Body::empty())
        .unwrap()
}

fn manifest(id: &str, extra: &Value) -> Manifest {
    let mut value = json!({
        "id": id, "name": "Svc", "version": "1.0.0",
        "runtime": {"binary": "/nonexistent/svc", "health": "/healthz"},
        "api": {"openapi": "/openapi.json"},
        "public_paths": [format!("/api/v1/{id}/public/*")],
        "ui": {"plugin": "/ui/remoteEntry.js"},
        "permissions": {format!("{id}:greet"): "Greet"},
        "roles": {"member": [format!("{id}:read")]},
        "events": {"webhook": "/omz/events"}
    });
    for (key, item) in extra.as_object().unwrap() {
        value[key] = item.clone();
    }
    serde_json::from_value(value).unwrap()
}

/// A module row pointing at `port`, as a finished install leaves it.
async fn running(state: &AppState, manifest: &Manifest, port: u16) {
    let pool = state.db().unwrap().pool();
    store::save(pool, manifest, &Source::Inline, port, None)
        .await
        .unwrap();
    store::set_status(pool, &manifest.id, Status::Running, "")
        .await
        .unwrap();
}

async fn call(
    app: &Router,
    method: &str,
    uri: &str,
    auth: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = HttpRequest::builder().method(method).uri(uri);
    if let Some(auth) = auth {
        request = request.header("authorization", auth);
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
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 1 << 20).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (parts.status, parts.headers, value)
}

/// Checks `token` against the server's JWKS and returns its claims.
async fn verified(app: &Router, token: &str) -> Value {
    let (status, _, jwks) = call(app, "GET", "/.well-known/jwks.json", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let x = URL_SAFE_NO_PAD
        .decode(jwks["keys"][0]["x"].as_str().unwrap())
        .unwrap();
    let (input, signature) = token.rsplit_once('.').unwrap();
    UnparsedPublicKey::new(&ED25519, x)
        .verify(
            input.as_bytes(),
            &URL_SAFE_NO_PAD.decode(signature).unwrap(),
        )
        .expect("the token verifies against the JWKS");
    let body = input.split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).unwrap()).unwrap()
}

fn local(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

#[tokio::test]
async fn calls_reach_the_service_as_a_signed_actor_without_server_credentials() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let request = HttpRequest::builder()
        .uri("/api/v1/hello/echo?x=1")
        .header(
            "authorization",
            "Bearer user:member,hello:read,people:admin",
        )
        .header("cookie", "omz_session=abc; theme=dark")
        .header("x-omz-actor", "forged")
        .body(Body::empty())
        .unwrap();
    let response = h.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let echoed: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(echoed["path"], "/api/v1/hello/echo?x=1");
    let headers = &echoed["headers"];
    assert!(headers.get("authorization").is_none());
    assert_eq!(headers["cookie"], "theme=dark");
    let claims = verified(&h.app, headers["x-omz-actor"].as_str().unwrap()).await;
    assert_eq!(claims["aud"], "hello");
    assert_eq!(claims["sub"], ADA.to_string());
    assert_eq!(claims["email"], "ada@example.com");
    assert_eq!(claims["name"], "Ada Lovelace");
    assert_eq!(claims["permissions"], json!(["hello:read"]));
    assert_eq!(claims["actor_type"], "user");
    assert!(claims.get("key_id").is_none());
    assert_eq!(
        claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(),
        60
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn keys_and_agents_are_told_apart() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let (_, _, echoed) = call(
        &h.app,
        "GET",
        "/api/v1/hello/echo",
        Some("Bearer key:hello:admin"),
        None,
    )
    .await;
    let claims = verified(&h.app, echoed["headers"]["x-omz-actor"].as_str().unwrap()).await;
    assert_eq!(claims["actor_type"], "api_key");
    assert_eq!(claims["key_id"], Uuid::from_u128(0x6e7).to_string());
    assert_eq!(
        claims["permissions"],
        json!(["hello:read", "hello:write", "hello:admin", "hello:greet"])
    );
    let mut request = HttpRequest::builder()
        .uri("/api/v1/hello/echo")
        .header("authorization", "Bearer key:hello:greet")
        .body(Body::empty())
        .unwrap();
    request.extensions_mut().insert(AgentCall);
    let response = h.app.clone().oneshot(request).await.unwrap();
    let echoed: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    let claims = verified(&h.app, echoed["headers"]["x-omz-actor"].as_str().unwrap()).await;
    assert_eq!(claims["actor_type"], "agent");
    assert_eq!(claims["permissions"], json!(["hello:greet"]));
    h.temp.drop().await;
}

#[tokio::test]
async fn anonymous_callers_reach_public_paths_and_the_ui_only() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let (status, _, body) = call(&h.app, "GET", "/api/v1/hello/echo", None, None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("unauthorized"))
    );
    let (status, headers, body) =
        call(&h.app, "GET", "/api/v1/hello/public/ping", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["headers"].get("x-omz-actor").is_none());
    assert_eq!(
        headers["x-request-id"].to_str().unwrap(),
        body["headers"]["x-request-id"].as_str().unwrap()
    );
    let (status, _, body) = call(
        &h.app,
        "GET",
        "/modules/hello/ui/remoteEntry.js?v=1",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["path"], "/ui/remoteEntry.js?v=1");
    let (status, _, body) = call(
        &h.app,
        "GET",
        "/api/v1/nobody/echo",
        Some("Bearer user:admin"),
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );
    let (status, _, _) = call(
        &h.app,
        "GET",
        "/api/elsewhere",
        Some("Bearer user:admin"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &h.app,
        "GET",
        "/modules/nobody/ui/remoteEntry.js",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    h.temp.drop().await;
}

#[tokio::test]
async fn switched_off_modules_and_hosts_answer_not_found() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let pool = h.state.db().unwrap().pool();
    store::set_enabled(pool, "hello", ModuleState::Disabled)
        .await
        .unwrap();
    for uri in ["/api/v1/hello/echo", "/modules/hello/ui/remoteEntry.js"] {
        let (status, _, body) = call(&h.app, "GET", uri, Some("Bearer user:admin"), None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("module_disabled")),
            "{uri}"
        );
    }
    store::set_enabled(pool, "hello", ModuleState::Enabled)
        .await
        .unwrap();
    let mut headless = manifest("hello", &json!({}));
    headless.ui = None;
    store::save(pool, &headless, &Source::Inline, port, None)
        .await
        .unwrap();
    let (status, _, body) = call(
        &h.app,
        "GET",
        "/modules/hello/ui/remoteEntry.js",
        None,
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found")),
        "a module without a UI serves none"
    );
    module::set_state(&h.state, crate::ID, ModuleState::Disabled)
        .await
        .unwrap();
    let (status, _, body) = call(
        &h.app,
        "GET",
        "/api/v1/hello/echo",
        Some("Bearer user:admin"),
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );
    assert_eq!(
        serde_json::to_value(crate::openapi(&h.state).await).unwrap()["paths"],
        json!({})
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn streams_and_upgrades_pass_through_unbuffered() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let proxy = listen(h.app.clone()).await;
    let mut stream = TcpStream::connect(("127.0.0.1", proxy)).await.unwrap();
    stream
        .write_all(b"GET /api/v1/hello/stream HTTP/1.1\r\nhost: x\r\nauthorization: Bearer user:admin\r\n\r\n")
        .await
        .unwrap();
    let mut got = String::new();
    let mut buffer = [0_u8; 1024];
    let started = Instant::now();
    while !got.contains("data: one") {
        let read = timeout(Duration::from_secs(3), stream.read(&mut buffer))
            .await
            .unwrap()
            .unwrap();
        got.push_str(&String::from_utf8_lossy(&buffer[..read]));
    }
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "the first event came before the stream ended"
    );
    assert!(got.contains("text/event-stream"), "{got}");
    assert!(!got.contains("data: two"));
    let mut socket = TcpStream::connect(("127.0.0.1", proxy)).await.unwrap();
    socket
        .write_all(b"GET /api/v1/hello/upgrade HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: echo\r\nauthorization: Bearer user:admin\r\n\r\n")
        .await
        .unwrap();
    let read = timeout(Duration::from_secs(3), socket.read(&mut buffer))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&buffer[..read]).starts_with("HTTP/1.1 101"));
    socket.write_all(b"hello").await.unwrap();
    let read = timeout(Duration::from_secs(3), socket.read(&mut buffer))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buffer[..read], b"HELLO");
    h.temp.drop().await;
}

#[tokio::test]
async fn operations_and_the_ui_register_from_the_running_service() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    let manifest = manifest("hello", &json!({}));
    running(&h.state, &manifest, port).await;
    let pool = h.state.db().unwrap().pool();
    let row = store::get(pool, "hello").await.unwrap();
    let notes = install::refresh_openapi(&h.state, &row).await.unwrap();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(
        notes[0].contains("GET /healthz") || notes[0].contains("/healthz"),
        "{notes:?}"
    );
    let doc = serde_json::to_value(crate::openapi(&h.state).await).unwrap();
    assert_eq!(
        doc["paths"]["/api/v1/hello/echo"]["get"]["operationId"],
        "hello.echo"
    );
    assert_eq!(install::register_ui(&h.state, &row).await.unwrap(), None);
    let entry: String = sqlx::query_scalar(
        "SELECT url FROM omz.platform_plugin_versions WHERE plugin_id = 'service.hello'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(entry, "/modules/hello/ui/remoteEntry.js?v=1.0.0");
    let audience: Value =
        sqlx::query_scalar("SELECT audience FROM omz.platform_plugins WHERE id = 'service.hello'")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(audience["roles"], json!(["hello:read"]));
    assert_eq!(audience["everyone"], json!(false));
    let (_, _, listed) = call(
        &h.app,
        "GET",
        "/api/v1/services/hello",
        Some("Bearer user:admin"),
        None,
    )
    .await;
    assert_eq!(listed["operations"], json!(["hello.echo"]));
    assert_eq!(listed["plugin"], "service.hello");
    assert_eq!(listed["runtime"], "systemd");
    store::set_enabled(pool, "hello", ModuleState::Disabled)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(crate::openapi(&h.state).await).unwrap()["paths"],
        json!({})
    );
    let mut quiet = manifest.clone();
    quiet.api.openapi = Some("/missing.json".into());
    quiet.ui = None;
    store::save(pool, &quiet, &Source::Inline, port, None)
        .await
        .unwrap();
    let row = store::get(pool, "hello").await.unwrap();
    let notes = install::refresh_openapi(&h.state, &row).await.unwrap();
    assert!(notes[0].contains("HTTP 404"), "{notes:?}");
    assert_eq!(install::register_ui(&h.state, &row).await.unwrap(), None);
    h.temp.drop().await;
}

#[tokio::test]
async fn a_ui_without_a_plugin_manifest_is_left_out_with_a_reason() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    let manifest = manifest("hello", &json!({}));
    running(&h.state, &manifest, port).await;
    let pool = h.state.db().unwrap().pool();
    let mut elsewhere = manifest.clone();
    elsewhere.ui = Some(Ui {
        plugin: "/elsewhere/remoteEntry.js".into(),
    });
    store::save(pool, &elsewhere, &Source::Inline, port, None)
        .await
        .unwrap();
    let row = store::get(pool, "hello").await.unwrap();
    let note = install::register_ui(&h.state, &row).await.unwrap().unwrap();
    assert!(note.contains("answered HTTP 404"), "{note}");
    let mut odd = manifest.clone();
    odd.ui = Some(Ui {
        plugin: "/ui/text/remoteEntry.js".into(),
    });
    store::save(pool, &odd, &Source::Inline, port, None)
        .await
        .unwrap();
    let row = store::get(pool, "hello").await.unwrap();
    let note = install::register_ui(&h.state, &row).await.unwrap().unwrap();
    assert!(note.contains("is not a plugin manifest"), "{note}");
    h.temp.drop().await;
}

#[tokio::test]
async fn health_checks_follow_the_service() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    let pool = h.state.db().unwrap().pool();
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let closed = pick_port(None, &[port]).unwrap();
    running(&h.state, &manifest("gone", &json!({})), closed).await;
    install::check_all(&h.state).await.unwrap();
    assert_eq!(
        store::get(pool, "hello").await.unwrap().status(),
        Status::Running
    );
    assert!(store::get(pool, "hello").await.unwrap().openapi.is_some());
    assert_eq!(
        store::get(pool, "gone").await.unwrap().status(),
        Status::Unhealthy
    );
    runtime::wait_healthy(&h.state, local(port), "/healthz", Duration::from_secs(1))
        .await
        .unwrap();
    let error = runtime::wait_healthy(&h.state, local(closed), "/healthz", Duration::from_secs(1))
        .await
        .unwrap_err();
    assert_eq!(error.body().error.code, "service_unhealthy");
    let missing = format!("http://127.0.0.1:{port}/missing");
    let answer = runtime::healthy(&h.state, &missing).await.unwrap_err();
    assert!(answer.starts_with("HTTP 404"), "{answer}");
    let late = pick_port(None, &[port, closed]).unwrap();
    tokio::spawn(async move {
        sleep(Duration::from_millis(1200)).await;
        let listener = TcpListener::bind(("127.0.0.1", late)).await.unwrap();
        let app = Router::new().route("/healthz", get(|| async { "ok" }));
        serve(listener, app).await.unwrap();
    });
    runtime::wait_healthy(&h.state, local(late), "/healthz", Duration::from_secs(10))
        .await
        .unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn health_checks_leave_switched_off_and_installing_modules_and_known_operations_alone() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    let pool = h.state.db().unwrap().pool();
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let known = json!({"openapi": "3.1.0", "info": {"title": "kept", "version": "1"}, "paths": {}});
    store::set_openapi(pool, "hello", &known).await.unwrap();
    let mut taken = vec![port];
    for (id, status) in [
        ("zzoff", Status::Stopped),
        ("zzinstalling", Status::Installing),
    ] {
        let closed = pick_port(None, &taken).unwrap();
        taken.push(closed);
        running(&h.state, &manifest(id, &json!({})), closed).await;
        store::set_status(pool, id, status, "").await.unwrap();
    }
    store::set_enabled(pool, "zzoff", ModuleState::Disabled)
        .await
        .unwrap();
    install::check_all(&h.state).await.unwrap();
    assert_eq!(
        store::get(pool, "zzoff").await.unwrap().status(),
        Status::Stopped
    );
    assert_eq!(
        store::get(pool, "zzinstalling").await.unwrap().status(),
        Status::Installing
    );
    let hello = store::get(pool, "hello").await.unwrap();
    assert_eq!(
        hello.openapi.map(|doc| doc.0),
        Some(known),
        "operations are read once"
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn events_go_out_in_order_from_the_time_a_module_subscribes() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({"events": {"webhook": "/omz/events", "types": ["person.created", "group.member_added"]}})), port).await;
    let pool = h.state.db().unwrap().pool();
    let admin = Actor::User {
        id: ADA,
        email: "ada@example.com".into(),
        roles: vec!["admin".into()],
    };
    let before = Uuid::now_v7();
    audit::record(
        pool,
        &admin,
        "people.create",
        &format!("person:{before}"),
        &json!({}),
    )
    .await
    .unwrap();
    events::dispatch(&h.state).await.unwrap();
    assert!(
        seen.lock().unwrap().is_empty(),
        "events from before subscribing stay out"
    );
    let person = Uuid::now_v7();
    let group = Uuid::now_v7();
    audit::record(
        pool,
        &admin,
        "people.update",
        &format!("person:{person}"),
        &json!({}),
    )
    .await
    .unwrap();
    audit::record(
        pool,
        &admin,
        "people.create",
        &format!("person:{person}"),
        &json!({"email": "b@example.com"}),
    )
    .await
    .unwrap();
    audit::record(
        pool,
        &admin,
        "access.group.member_add",
        &format!("group:{group}"),
        &json!({"user": person}),
    )
    .await
    .unwrap();
    events::dispatch(&h.state).await.unwrap();
    let got = seen.lock().unwrap().clone();
    assert_eq!(got.len(), 2, "{got:?}");
    assert_eq!(
        (got[0]["type"].as_str(), got[0]["person_id"].as_str()),
        (Some("person.created"), Some(person.to_string().as_str()))
    );
    assert_eq!(got[1]["group_id"], group.to_string());
    events::dispatch(&h.state).await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2, "nothing is sent twice");
    h.temp.drop().await;
}

#[tokio::test]
async fn the_service_environment_names_everything_it_needs() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest(
        "hello",
        &json!({"database": true, "secrets": ["SIGNING_KEY"]}),
    );
    store::save(
        pool,
        &manifest,
        &Source::Inline,
        17555,
        Some(&Access::Shared),
    )
    .await
    .unwrap();
    let row = store::get(pool, "hello").await.unwrap();
    let vars: BTreeMap<String, String> = install::environment(&h.state, &row, "omz_k_tok")
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(vars["PORT"], "17555");
    assert_eq!(vars["HOST"], "127.0.0.1");
    assert_eq!(vars["OMZ_URL"], "http://127.0.0.1:7480");
    assert_eq!(vars["OMZ_MODULE_ID"], "hello");
    assert_eq!(vars["OMZ_MODULE_TOKEN"], "omz_k_tok");
    assert_eq!(
        vars["OMZ_JWKS_URL"],
        "http://127.0.0.1:7480/.well-known/jwks.json"
    );
    assert_eq!(vars["OMZ_PUBLIC_URL"], "https://0.0.0.0:7443");
    assert_eq!(vars["OMZ_UI_BASE"], "/modules/hello/ui/");
    assert_eq!(vars["OMZ_DB_SCHEMA"], "hello");
    assert!(
        vars["DATABASE_URL"].contains("search_path%3Dhello"),
        "{}",
        vars["DATABASE_URL"]
    );
    let tls = engines::database_tls(&h.state).await.unwrap();
    assert_eq!(vars.get("DATABASE_CA").map(String::as_str), tls.ca());
    assert_eq!(vars["SIGNING_KEY"].len(), 64);
    let again: BTreeMap<String, String> = install::environment(&h.state, &row, "omz_k_tok")
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(
        again["SIGNING_KEY"], vars["SIGNING_KEY"],
        "secrets are made once"
    );
    settings::set(
        pool,
        omz_identity::PUBLIC_URL_SETTING,
        &"https://work.example.com",
    )
    .await
    .unwrap();
    assert_eq!(
        install::public_url(&h.state).await.unwrap(),
        "https://work.example.com"
    );
    let no_db = Manifest {
        database: false,
        ..manifest
    };
    store::save(pool, &no_db, &Source::Inline, 17555, None)
        .await
        .unwrap();
    let row = store::get(pool, "hello").await.unwrap();
    let vars: BTreeMap<String, String> = install::environment(&h.state, &row, "t")
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert!(!vars.contains_key("DATABASE_URL"));
    h.temp.drop().await;
}

#[tokio::test]
async fn install_provisions_then_records_a_failed_deploy_and_purge_cleans_up() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest("zzinstall", &json!({"database": true}));
    let body = || InstallBody {
        manifest: Some(manifest.clone()),
        source: None,
    };
    let error = install::install(&h.state, body()).await.unwrap_err();
    let row = store::get(pool, "zzinstall").await.unwrap();
    assert_eq!(row.status(), Status::Failed);
    assert_eq!(row.detail, error.to_string());
    let database: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await
        .unwrap();
    let role = role_name("zzinstall", &database);
    assert_eq!(row.access(), Some(Access::Own { role: role.clone() }));
    let password = store::secret(&h.state, "zzinstall", store::DB_PASSWORD)
        .await
        .unwrap()
        .unwrap();
    let server = server_url(&h.state).unwrap();
    let url = service_url(&server, "zzinstall", &row.access().unwrap(), &password, &[]).unwrap();
    let own = PgPool::connect(url.as_str()).await.unwrap();
    sqlx::query("CREATE TABLE greetings (id int)")
        .execute(&own)
        .await
        .unwrap();
    let schema: String = sqlx::query_scalar(
        "SELECT table_schema::text FROM information_schema.tables WHERE table_name = 'greetings'",
    )
    .fetch_one(&own)
    .await
    .unwrap();
    assert_eq!(schema, "zzinstall");
    assert!(
        sqlx::query("SELECT * FROM omz.settings")
            .fetch_all(&own)
            .await
            .is_err(),
        "a service cannot read the server's tables"
    );
    own.close().await;
    install::remove(&h.state, "zzinstall", Purge::Data)
        .await
        .unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn install_refuses_taken_ids_and_mixed_bodies() {
    let Some(h) = harness().await else { return };
    let manifest = manifest("zzinstall", &json!({}));
    let body = || InstallBody {
        manifest: Some(manifest.clone()),
        source: None,
    };
    install::install(&h.state, body()).await.unwrap_err();
    let again = install::install(&h.state, body()).await.unwrap_err();
    assert_eq!(again.body().error.code, "module_exists");
    let taken = InstallBody {
        manifest: Some(Manifest {
            id: "people".into(),
            ..manifest.clone()
        }),
        source: None,
    };
    assert_eq!(
        install::install(&h.state, taken)
            .await
            .unwrap_err()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let both = InstallBody {
        manifest: Some(manifest.clone()),
        source: Some("x".into()),
    };
    assert_eq!(
        install::install(&h.state, both)
            .await
            .unwrap_err()
            .body()
            .error
            .code,
        "manifest_or_source"
    );
    install::remove(&h.state, "zzinstall", Purge::Data)
        .await
        .unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn reinstalls_keep_data_until_purged() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest("zzinstall", &json!({"database": true}));
    let body = || InstallBody {
        manifest: Some(manifest.clone()),
        source: None,
    };
    install::install(&h.state, body()).await.unwrap_err();
    let database: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await
        .unwrap();
    let role = role_name("zzinstall", &database);
    let password = store::secret(&h.state, "zzinstall", store::DB_PASSWORD)
        .await
        .unwrap()
        .unwrap();
    let off = install::set_enabled(&h.state, "zzinstall", ModuleState::Disabled)
        .await
        .unwrap();
    assert!(!off.enabled);
    install::remove(&h.state, "zzinstall", Purge::Keep)
        .await
        .unwrap();
    assert!(store::find(pool, "zzinstall").await.unwrap().is_none());
    let kept: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzinstall')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(kept, "the schema stays without purge");
    assert_eq!(
        store::secret(&h.state, "zzinstall", store::DB_PASSWORD)
            .await
            .unwrap(),
        Some(password.clone())
    );
    install::install(&h.state, body()).await.unwrap_err();
    assert_eq!(
        store::secret(&h.state, "zzinstall", store::DB_PASSWORD)
            .await
            .unwrap(),
        Some(password),
        "a reinstall keeps the data's password"
    );
    install::remove(&h.state, "zzinstall", Purge::Data)
        .await
        .unwrap();
    let gone: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzinstall')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(!gone);
    let role_left: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
            .bind(&role)
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(!role_left);
    assert_eq!(
        store::secret(&h.state, "zzinstall", store::DB_PASSWORD)
            .await
            .unwrap(),
        None
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn a_source_that_is_not_a_url_is_read_as_an_image() {
    let Some(h) = harness().await else { return };
    let body = InstallBody {
        manifest: None,
        source: Some("Not A/valid image:ref".into()),
    };
    let error = install::install(&h.state, body).await.unwrap_err();
    assert_eq!(error.body().error.code, "service_runtime_failed", "{error}");
    h.temp.drop().await;
}

#[tokio::test]
async fn update_reads_the_manifest_again_or_takes_a_new_one() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest("zzupdate", &json!({}));
    let served = manifest.clone();
    let source =
        listen(Router::new().route("/omz-module.json", get(move || async move { Json(served) })))
            .await;
    let url = format!("http://127.0.0.1:{source}/omz-module.json");
    let from_url = InstallBody {
        manifest: None,
        source: Some(url.clone()),
    };
    install::install(&h.state, from_url).await.unwrap_err();
    let row = store::get(pool, "zzupdate").await.unwrap();
    assert_eq!(row.source, Source::Url(url));
    install::update(&h.state, "zzupdate", InstallBody::default())
        .await
        .unwrap_err();
    let newer = Manifest {
        version: "2.0.0".into(),
        ..manifest.clone()
    };
    install::update(
        &h.state,
        "zzupdate",
        InstallBody {
            manifest: Some(newer),
            source: None,
        },
    )
    .await
    .unwrap_err();
    let row = store::get(pool, "zzupdate").await.unwrap();
    assert_eq!(
        (row.manifest.version.as_str(), &row.source),
        ("2.0.0", &Source::Inline)
    );
    let error = install::update(&h.state, "zzupdate", InstallBody::default())
        .await
        .unwrap_err();
    assert_eq!(error.body().error.code, "manifest_or_source");
    let other = Manifest {
        id: "zzother".into(),
        permissions: BTreeMap::new(),
        roles: BTreeMap::new(),
        public_paths: vec![],
        ..manifest
    };
    let error = install::update(
        &h.state,
        "zzupdate",
        InstallBody {
            manifest: Some(other),
            source: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.body().error.code, "invalid_manifest");
    install::remove(&h.state, "zzupdate", Purge::Data)
        .await
        .unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn operations_check_permissions_and_bodies() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(&h.state, &manifest("hello", &json!({})), port).await;
    let member = Some("Bearer user:member");
    assert_eq!(
        call(&h.app, "GET", "/api/v1/services", member, None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let (status, _, listed) = call(
        &h.app,
        "GET",
        "/api/v1/services",
        Some("Bearer user:services:read"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["items"][0]["id"], "hello");
    assert_eq!(listed["items"][0]["status"], "running");
    assert_eq!(
        listed["items"][0]["permissions"],
        json!(["hello:read", "hello:write", "hello:admin", "hello:greet"])
    );
    for (method, uri) in [
        ("POST", "/api/v1/services"),
        ("PUT", "/api/v1/services/hello"),
        ("PATCH", "/api/v1/services/hello"),
        ("DELETE", "/api/v1/services/hello"),
        ("GET", "/api/v1/services/hello/logs"),
    ] {
        let (status, _, _) = call(
            &h.app,
            method,
            uri,
            Some("Bearer user:services:read"),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}");
    }
    h.temp.drop().await;
}

#[tokio::test]
async fn operations_refuse_bad_bodies_and_switch_and_remove_modules() {
    let Some(h) = harness().await else { return };
    running(&h.state, &manifest("hello", &json!({})), 17998).await;
    let admin = Some("Bearer user:admin");
    let (status, _, body) = call(
        &h.app,
        "POST",
        "/api/v1/services",
        admin,
        Some(json!({"manifest": {"id": "x"}})),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_body"))
    );
    let (status, _, body) = call(&h.app, "POST", "/api/v1/services", admin, None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("manifest_or_source"))
    );
    let (status, _, body) = call(&h.app, "PATCH", "/api/v1/services/hello", admin, None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_body"))
    );
    let (status, _, _) = call(&h.app, "GET", "/api/v1/services/nobody", admin, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let pool = h.state.db().unwrap().pool();
    store::set_status(pool, "hello", Status::Failed, "broken")
        .await
        .unwrap();
    let (status, _, body) = call(
        &h.app,
        "PATCH",
        "/api/v1/services/hello",
        admin,
        Some(json!({"enabled": false})),
    )
    .await;
    assert_eq!((status, &body["enabled"]), (StatusCode::OK, &json!(false)));
    let (status, _, body) = call(&h.app, "PUT", "/api/v1/services/hello", admin, None).await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("manifest_or_source"))
    );
    let (status, _, _) = call(
        &h.app,
        "DELETE",
        "/api/v1/services/hello?purge=true",
        admin,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(store::find(pool, "hello").await.unwrap().is_none());
    assert_eq!(crate::modules(&h.state).await, Vec::new());
    h.temp.drop().await;
}

#[tokio::test]
async fn declared_secrets_can_be_replaced() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest("hello", &json!({"secrets": ["SIGNING_KEY"]}));
    store::save(pool, &manifest, &Source::Inline, 17990, None)
        .await
        .unwrap();
    store::set_status(pool, "hello", Status::Failed, "")
        .await
        .unwrap();
    let admin = Some("Bearer user:admin");
    let uri = "/api/v1/services/hello/secrets/SIGNING_KEY";
    let (status, _, _) = call(
        &h.app,
        "PUT",
        uri,
        Some("Bearer user:services:read"),
        Some(json!({"value": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, view) =
        call(&h.app, "PUT", uri, admin, Some(json!({"value": "old-key"}))).await;
    assert_eq!((status, &view["id"]), (StatusCode::OK, &json!("hello")));
    assert_eq!(
        store::secret(&h.state, "hello", "SIGNING_KEY")
            .await
            .unwrap()
            .as_deref(),
        Some("old-key")
    );
    for (uri, body, code) in [
        (
            "/api/v1/services/hello/secrets/OTHER",
            json!({"value": "x"}),
            "unknown_secret",
        ),
        (uri, json!({"value": ""}), "invalid_secret"),
        (uri, json!({"value": "a\nb"}), "invalid_secret"),
    ] {
        let (status, _, body) = call(&h.app, "PUT", uri, admin, Some(body)).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some(code))
        );
    }
    store::set_status(pool, "hello", Status::Running, "")
        .await
        .unwrap();
    let error = install::set_secret(&h.state, "hello", "SIGNING_KEY", "new-key")
        .await
        .unwrap_err();
    assert_eq!(
        store::get(pool, "hello").await.unwrap().status(),
        Status::Failed,
        "{error}"
    );
    assert_eq!(
        store::secret(&h.state, "hello", "SIGNING_KEY")
            .await
            .unwrap()
            .as_deref(),
        Some("new-key"),
        "the value is kept even when the restart fails"
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn the_module_list_and_catalog_show_installed_services() {
    let Some(h) = harness().await else { return };
    running(&h.state, &manifest("zzlisted", &json!({})), 17999).await;
    assert_eq!(
        crate::modules(&h.state).await,
        vec![crate::Listed {
            id: "zzlisted".into(),
            name: "Svc".into(),
            enabled: true
        }]
    );
    assert!(crate::is_service(&h.state, "zzlisted").await);
    assert!(!crate::is_service(&h.state, "people").await);
    let admin = Actor::User {
        id: ADA,
        email: "ada@example.com".into(),
        roles: vec!["admin".into()],
    };
    crate::announce(&h.state).await.unwrap();
    let held = omz_identity::me(&h.state, &admin)
        .await
        .unwrap()
        .permissions;
    assert!(held.contains(&"zzlisted:greet".to_owned()), "{held:?}");
    assert!(held.contains(&"notify:send".to_owned()), "{held:?}");
    omz_identity::withdraw("zzlisted");
    let pool = h.state.db().unwrap().pool();
    store::set_status(pool, "zzlisted", Status::Failed, "")
        .await
        .unwrap();
    let listed = crate::set_state(&h.state, "zzlisted", ModuleState::Disabled)
        .await
        .unwrap();
    assert_eq!(
        listed,
        crate::Listed {
            id: "zzlisted".into(),
            name: "Svc".into(),
            enabled: false
        }
    );
    h.temp.drop().await;
}

#[test]
fn ports_prefer_the_manifest_and_skip_taken_ones() {
    let listener = StdListener::bind("127.0.0.1:0").unwrap();
    let busy = listener.local_addr().unwrap().port();
    let picked = pick_port(Some(busy), &[]).unwrap();
    assert!((17500..=17999).contains(&picked), "{picked}");
    drop(listener);
    assert_eq!(pick_port(Some(busy), &[]), Some(busy));
    assert_ne!(pick_port(Some(busy), &[busy]), Some(busy));
    assert_ne!(pick_port(None, &[picked]), Some(picked));
}

#[tokio::test]
async fn without_createrole_a_module_shares_the_server_s_user_in_its_own_schema() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let user = format!("{}_plain", temp.name);
    for sql in [
        format!("CREATE ROLE {user} LOGIN PASSWORD 'pw' NOCREATEROLE"),
        format!("ALTER DATABASE {} OWNER TO {user}", temp.name),
    ] {
        sqlx::query(AssertSqlSafe(sql))
            .execute(&temp.admin)
            .await
            .unwrap();
    }
    let mut plain = PgConnectOptions::from_str(&temp.url)
        .unwrap()
        .to_url_lossy();
    plain.set_username(&user).unwrap();
    plain.set_password(Some("pw")).unwrap();
    let h = harness_on(temp, plain.as_str()).await;
    let pool = h.state.db().unwrap().pool();
    let access = provision(&h.state, "zzshared", "unused").await.unwrap();
    assert_eq!(access, Access::Shared);
    let schema: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzshared')")
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(schema);
    let server = server_url(&h.state).unwrap();
    let url = service_url(&server, "zzshared", &access, "unused", &[]).unwrap();
    assert_eq!(url.username(), user);
    let shared = PgPool::connect(url.as_str()).await.unwrap();
    sqlx::query("CREATE TABLE notes (id int)")
        .execute(&shared)
        .await
        .unwrap();
    let placed: String = sqlx::query_scalar(
        "SELECT table_schema::text FROM information_schema.tables WHERE table_name = 'notes'",
    )
    .fetch_one(&shared)
    .await
    .unwrap();
    assert_eq!(placed, "zzshared");
    shared.close().await;
    purge(&h.state, "zzshared", &access).await.unwrap();
    h.temp.drop().await;
    let admin = PgPool::connect(&env::var("OMZ_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_roles WHERE rolname = $1")
        .bind(&user)
        .fetch_one(&admin)
        .await
        .unwrap();
    assert_eq!(left, 0, "the test's own role goes with its database");
}

#[tokio::test]
async fn a_quote_in_a_password_stays_inside_it() {
    let Some(h) = harness().await else { return };
    let access = provision(&h.state, "zzquote", "it's").await.unwrap();
    let server = server_url(&h.state).unwrap();
    let url = service_url(&server, "zzquote", &access, "it's", &[]).unwrap();
    PgPool::connect(url.as_str()).await.unwrap().close().await;
    purge(&h.state, "zzquote", &access).await.unwrap();
    h.temp.drop().await;
}

/// Whether the connection `pool` hands out uses TLS.
async fn uses_tls(pool: &PgPool) -> bool {
    sqlx::query_scalar(
        "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The `DATABASE_URL` service `zztls` starts with when its manifest names `driver`.
async fn tls_service_url(h: &Harness, access: &Access, driver: &str) -> String {
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest(
        "zztls",
        &json!({"database": true, "database_driver": driver}),
    );
    store::save(pool, &manifest, &Source::Inline, 17556, Some(access))
        .await
        .unwrap();
    let row = store::get(pool, "zztls").await.unwrap();
    let vars: BTreeMap<String, String> = install::environment(&h.state, &row, "t")
        .await
        .unwrap()
        .into_iter()
        .collect();
    vars["DATABASE_URL"].clone()
}

#[tokio::test]
async fn a_service_reaches_its_schema_over_the_servers_tls() {
    let Some(h) = harness().await else { return };
    let tls = engines::database_tls(&h.state).await.unwrap();
    let server_tls = uses_tls(h.state.db().unwrap().pool()).await;
    assert_eq!(server_tls, tls != engines::EngineTls::Off, "{tls:?}");
    let password = store::ensure_secret(&h.state, "zztls", store::DB_PASSWORD)
        .await
        .unwrap();
    let access = provision(&h.state, "zztls", &password).await.unwrap();
    let libpq = tls_service_url(&h, &access, "libpq").await;
    let service = PgPool::connect(&libpq).await.unwrap();
    assert_eq!(uses_tls(&service).await, server_tls, "{libpq}");
    service.close().await;
    let node = tls_service_url(&h, &access, "node-postgres").await;
    let mode = match tls {
        engines::EngineTls::Off => "sslmode=disable",
        engines::EngineTls::NoVerify => "sslmode=no-verify",
        engines::EngineTls::Verify { .. } => "sslmode=verify-",
    };
    assert!(node.contains(mode), "{node}");
    purge(&h.state, "zztls", &access).await.unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn each_server_seals_secrets_with_its_own_key() {
    let (Some(one), Some(two)) = (harness().await, harness().await) else {
        return;
    };
    let sealed = encrypt(&one.state, b"top secret").await.unwrap();
    assert_eq!(decrypt(&one.state, &sealed).await.unwrap(), b"top secret");
    assert!(decrypt(&two.state, &sealed).await.is_err());
    assert_ne!(encrypt(&one.state, b"top secret").await.unwrap(), sealed);
    one.temp.drop().await;
    two.temp.drop().await;
}

#[tokio::test]
async fn only_running_enabled_subscribers_get_events() {
    let Some(h) = harness().await else { return };
    let subscribed = json!({"events": {"webhook": "/omz/events"}});
    let pool = h.state.db().unwrap().pool();
    let mut heard = Vec::new();
    for (id, extra) in [
        ("zzoff", &subscribed),
        ("zzfailed", &subscribed),
        ("zzquiet", &json!({"events": null})),
        ("zzon", &subscribed),
    ] {
        let seen = Seen::default();
        let port = fake_service(id, Arc::clone(&seen)).await;
        running(&h.state, &manifest(id, extra), port).await;
        heard.push((id, seen));
    }
    store::set_enabled(pool, "zzoff", ModuleState::Disabled)
        .await
        .unwrap();
    store::set_status(pool, "zzfailed", Status::Failed, "")
        .await
        .unwrap();
    events::dispatch(&h.state).await.unwrap();
    let admin = Actor::User {
        id: ADA,
        email: "ada@example.com".into(),
        roles: vec!["admin".into()],
    };
    let person = format!("person:{}", Uuid::now_v7());
    audit::record(pool, &admin, "people.create", &person, &json!({}))
        .await
        .unwrap();
    events::dispatch(&h.state).await.unwrap();
    for (id, seen) in heard {
        let wanted = usize::from(id == "zzon");
        assert_eq!(seen.lock().unwrap().len(), wanted, "{id}");
        let cursor = store::get(pool, id).await.unwrap().events_cursor;
        assert_eq!(cursor.is_some(), id == "zzon", "{id}");
    }
    h.temp.drop().await;
}

#[tokio::test]
async fn the_background_work_delivers_events_by_itself() {
    let Some(h) = harness().await else { return };
    let seen = Seen::default();
    let port = fake_service("hello", Arc::clone(&seen)).await;
    running(
        &h.state,
        &manifest("hello", &json!({"events": {"webhook": "/omz/events"}})),
        port,
    )
    .await;
    let pool = h.state.db().unwrap().pool();
    events::dispatch(&h.state).await.unwrap();
    let admin = Actor::User {
        id: ADA,
        email: "ada@example.com".into(),
        roles: vec!["admin".into()],
    };
    let person = Uuid::now_v7();
    audit::record(
        pool,
        &admin,
        "people.deactivate",
        &format!("person:{person}"),
        &json!({}),
    )
    .await
    .unwrap();
    crate::start(&h.state);
    for _ in 0..100 {
        if !seen.lock().unwrap().is_empty() {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    let got = seen.lock().unwrap().clone();
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0]["type"], "person.deactivated");
    h.temp.drop().await;
}

#[tokio::test]
async fn the_store_keeps_ports_and_the_module_s_identity() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    assert_eq!(store::ports(pool).await.unwrap(), Vec::<u16>::new());
    for (id, port) in [("zzone", 17_501), ("zztwo", 17_502)] {
        store::save(pool, &manifest(id, &json!({})), &Source::Inline, port, None)
            .await
            .unwrap();
    }
    let mut ports = store::ports(pool).await.unwrap();
    ports.sort_unstable();
    assert_eq!(ports, [17_501, 17_502]);
    let (user, key) = (Uuid::now_v7(), Uuid::now_v7());
    store::set_identity(pool, "zzone", user, key).await.unwrap();
    let row = store::get(pool, "zzone").await.unwrap();
    assert_eq!((row.service_user, row.token_key), (Some(user), Some(key)));
    assert_eq!(store::get(pool, "zztwo").await.unwrap().service_user, None);
    h.temp.drop().await;
}

#[tokio::test]
async fn one_signing_key_per_database_whoever_makes_it_first() {
    let (Some(one), Some(two)) = (harness().await, harness().await) else {
        return;
    };
    let first = signer(&one.state).await.unwrap().jwks();
    let other = signer(&two.state).await.unwrap().jwks();
    assert_ne!(first, other);
    let (status, _, served) = call(&one.app, "GET", "/.well-known/jwks.json", None, None).await;
    assert_eq!((status, served), (StatusCode::OK, first));
    one.temp.drop().await;
    two.temp.drop().await;
}

#[tokio::test]
async fn a_test_that_stops_early_leaves_no_database_or_role_behind() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let role = role_name("zzleft", &temp.name);
    sqlx::query(AssertSqlSafe(format!("CREATE ROLE {role}")))
        .execute(&temp.admin)
        .await
        .unwrap();
    let (admin, name) = (temp.admin.clone(), temp.name.clone());
    drop(temp);
    let left: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM pg_database WHERE datname = $1), \
         (SELECT count(*) FROM pg_roles WHERE rolname = $2)",
    )
    .bind(&name)
    .bind(&role)
    .fetch_one(&admin)
    .await
    .unwrap();
    assert_eq!(left, (0, 0));
}

/// An engine that writes down when the admin operations stop and start it.
#[derive(Debug)]
struct Recording {
    calls: Mutex<Vec<&'static str>>,
}

impl Recording {
    fn push(&self, call: &'static str) {
        self.calls.lock().unwrap().push(call);
    }

    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }
}

impl ModuleEngine for Recording {
    fn id(&self) -> &'static str {
        "zzengine"
    }
    fn stop<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
        self.push("stop");
        Box::pin(async { Ok(()) })
    }
    fn start<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
        self.push("start");
        Box::pin(async { Ok(()) })
    }
    fn logs<'a>(&'a self, _state: &'a AppState, lines: u32) -> EngineFuture<'a, String> {
        Box::pin(async move { Ok(format!("engine said {lines}")) })
    }
}

static RECORDING: Recording = Recording {
    calls: Mutex::new(Vec::new()),
};

/// An engine whose data lives outside PostgreSQL: it writes its backups itself and notes the restores.
#[derive(Debug)]
struct Keeping {
    restored: Mutex<Vec<String>>,
}

impl ModuleEngine for Keeping {
    fn id(&self) -> &'static str {
        "zzkeeping"
    }
    fn stop<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn start<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn logs<'a>(&'a self, _state: &'a AppState, _lines: u32) -> EngineFuture<'a, String> {
        Box::pin(async { Ok(String::new()) })
    }
    fn own_backup(&self) -> Option<&dyn OwnBackup> {
        Some(self)
    }
}

impl OwnBackup for Keeping {
    fn backup<'a>(&'a self, _state: &'a AppState, file: &'a FsPath) -> EngineFuture<'a, ()> {
        Box::pin(async move {
            std_fs::write(file, b"the engine's own archive").unwrap();
            Ok(())
        })
    }
    fn restore<'a>(&'a self, _state: &'a AppState, file: &'a FsPath) -> EngineFuture<'a, ()> {
        Box::pin(async move {
            let content = std_fs::read_to_string(file).unwrap();
            self.restored.lock().unwrap().push(content);
            Ok(())
        })
    }
}

static KEEPING: Keeping = Keeping {
    restored: Mutex::new(Vec::new()),
};

const ADMIN_USER: Option<&str> = Some("Bearer user:admin");

async fn sql(pool: &PgPool, statement: &str) {
    sqlx::query(AssertSqlSafe(statement.to_owned()))
        .execute(pool)
        .await
        .unwrap();
}

async fn notes(url: &str) -> Vec<String> {
    let pool = PgPool::connect(url).await.unwrap();
    let notes = sqlx::query_scalar("SELECT body FROM notes ORDER BY body")
        .fetch_all(&pool)
        .await
        .unwrap();
    pool.close().await;
    notes
}

/// Backs up `id` as an admin and answers the file name.
async fn back_up(h: &Harness, id: &str) -> String {
    let uri = format!("/api/v1/services/{id}/backups");
    let (status, _, made) = call(&h.app, "POST", &uri, ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert!(made["bytes"].as_u64().unwrap() > 0, "{made}");
    let file = made["file"].as_str().unwrap().to_owned();
    assert!(is_backup_of(id, &file), "{file}");
    assert!(h.data.path().join("backups").join(id).join(&file).is_file());
    file
}

#[tokio::test]
async fn an_engine_database_is_provisioned_once_and_found_again() {
    let Some(h) = harness().await else { return };
    let db = engines::provision_database(&h.state, "zzengine")
        .await
        .unwrap();
    assert_eq!(db.name, format!("{}_zzengine", h.temp.name));
    assert_eq!(db.role, role_name("zzengine", &h.temp.name));
    let again = engines::provision_database(&h.state, "zzengine")
        .await
        .unwrap();
    assert_eq!(again, db);
    let found = engines::engine_database(&h.state, "zzengine")
        .await
        .unwrap();
    assert_eq!(found, Some(db));
    let none = engines::engine_database(&h.state, "zzother").await.unwrap();
    assert_eq!(none, None);
    let refused = engines::provision_database(&h.state, "Bad Id").await;
    assert!(refused.is_err());
    h.temp.drop().await;
}

#[tokio::test]
async fn an_engine_database_is_backed_up_and_restored_while_the_engine_is_stopped() {
    let Some(h) = harness().await else { return };
    engines::register(&RECORDING);
    let db = engines::provision_database(&h.state, "zzengine")
        .await
        .unwrap();
    let url = db.url(&server_url(&h.state).unwrap()).unwrap().to_string();
    let own = PgPool::connect(&url).await.unwrap();
    sql(&own, "CREATE TABLE notes (body text)").await;
    sql(&own, "INSERT INTO notes VALUES ('kept')").await;
    let file = back_up(&h, "zzengine").await;
    assert!(
        RECORDING.calls().is_empty(),
        "a backup leaves the engine running"
    );
    sql(&own, "INSERT INTO notes VALUES ('lost')").await;
    own.close().await;
    let body = Some(json!({"file": file}));
    let uri = "/api/v1/services/zzengine/restore";
    let (status, _, restored) = call(&h.app, "POST", uri, ADMIN_USER, body).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["file"], json!(file));
    assert_eq!(RECORDING.calls(), ["stop", "start"]);
    assert_eq!(notes(&url).await, ["kept"]);
    let uri = "/api/v1/services/zzengine/logs?lines=7";
    let (status, _, logs) = call(&h.app, "GET", uri, ADMIN_USER, None).await;
    assert_eq!(
        (status, logs),
        (StatusCode::OK, json!({"text": "engine said 7"}))
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn an_engine_with_its_own_data_writes_and_reads_its_backups_itself() {
    let Some(h) = harness().await else { return };
    engines::register(&KEEPING);
    let file = back_up(&h, "zzkeeping").await;
    let path = h.data.path().join("backups/zzkeeping").join(&file);
    assert_eq!(
        std_fs::read_to_string(&path).unwrap(),
        "the engine's own archive"
    );
    let body = Some(json!({"file": file}));
    let uri = "/api/v1/services/zzkeeping/restore";
    let (status, _, restored) = call(&h.app, "POST", uri, ADMIN_USER, body).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["id"], json!("zzkeeping"));
    assert_eq!(restored["file"], json!(file));
    assert_eq!(
        *KEEPING.restored.lock().unwrap(),
        ["the engine's own archive"]
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn backups_and_restores_refuse_members_strange_files_and_unknown_modules() {
    let Some(h) = harness().await else { return };
    engines::register(&RECORDING);
    engines::provision_database(&h.state, "zzengine")
        .await
        .unwrap();
    let restore = "/api/v1/services/zzengine/restore";
    let member = Some("Bearer user:member");
    for (path, body, auth, expected) in [
        (
            "/api/v1/services/zzengine/backups",
            None,
            member,
            StatusCode::FORBIDDEN,
        ),
        (
            restore,
            Some(json!({"file": "x.dump"})),
            member,
            StatusCode::FORBIDDEN,
        ),
        (
            restore,
            Some(json!({"file": "../x.dump"})),
            ADMIN_USER,
            StatusCode::BAD_REQUEST,
        ),
        (
            restore,
            Some(json!({"file": "zzengine-1.dump"})),
            ADMIN_USER,
            StatusCode::NOT_FOUND,
        ),
        (
            restore,
            Some(json!({})),
            ADMIN_USER,
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/v1/services/zznothing/backups",
            None,
            ADMIN_USER,
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _, answer) = call(&h.app, "POST", path, auth, body).await;
        assert_eq!(status, expected, "{path}: {answer}");
    }
    h.temp.drop().await;
}

#[tokio::test]
async fn a_service_module_backup_holds_its_schema_only() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    running(&h.state, &manifest("zzplain", &json!({})), 1).await;
    let uri = "/api/v1/services/zzplain/backups";
    let (status, _, answer) = call(&h.app, "POST", uri, ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert_eq!(answer["error"]["code"], json!("no_module_data"));

    let access = provision(&h.state, "zzdata", "pw").await.unwrap();
    running(&h.state, &manifest("zzdata", &json!({"database": true})), 2).await;
    sql(pool, "CREATE TABLE zzdata.items (n int)").await;
    let file = back_up(&h, "zzdata").await;
    let path = h.data.path().join("backups/zzdata").join(file);
    let listed = Process::new("pg_restore")
        .arg("--list")
        .arg(&path)
        .output()
        .unwrap();
    let listing = String::from_utf8_lossy(&listed.stdout);
    assert!(listing.contains("TABLE zzdata items"), "{listing}");
    assert!(!listing.contains("services_modules"), "{listing}");
    purge(&h.state, "zzdata", &access).await.unwrap();
    h.temp.drop().await;
}

#[tokio::test]
async fn the_catalog_lists_add_ons_and_marks_the_installed_ones() {
    let Some(h) = harness().await else { return };
    let installed = |body: &Value| {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| (entry["id"].clone(), entry["installed"].clone()))
            .collect::<Vec<_>>()
    };
    let uri = "/api/v1/services/catalog";
    let (status, _, _) = call(&h.app, "GET", uri, Some("Bearer user:member"), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let admin = Some("Bearer user:admin");
    let (status, _, body) = call(&h.app, "GET", uri, admin, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(installed(&body), [(json!("procure"), json!(false))]);
    assert_eq!(
        body["items"][0]["image"],
        json!("ghcr.io/couplet-physical-ai/omz-procure:0.2.4")
    );
    assert_eq!(body["items"][0]["source"], json!("openprocure"));
    assert_eq!(
        body["items"][0]["revision"],
        json!("3fe9787b3fc8e968ea3e69430a6c44b44b26d29d")
    );
    running(&h.state, &manifest("procure", &json!({})), 17998).await;
    let (_, _, body) = call(&h.app, "GET", uri, admin, None).await;
    assert_eq!(installed(&body), [(json!("procure"), json!(true))]);
    h.temp.drop().await;
}

async fn audited(pool: &PgPool, action: &str) -> Vec<(String, Value)> {
    sqlx::query_as("SELECT target, data FROM omz.audit_log WHERE action = $1 ORDER BY id")
        .bind(action)
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn backups_are_listed_newest_first_and_deleted_one_by_one() {
    let Some(h) = harness().await else { return };
    engines::register(&KEEPING);
    let older = back_up(&h, "zzkeeping").await;
    sleep(Duration::from_millis(5)).await;
    let newer = back_up(&h, "zzkeeping").await;
    std_fs::create_dir_all(h.data.path().join("backups/zzkeeping/sub")).unwrap();
    std_fs::write(h.data.path().join("backups/zzkeeping/notes.txt"), b"x").unwrap();
    std_fs::write(h.data.path().join("backups/README"), b"x").unwrap();
    let list = "/api/v1/services/backups";
    let member = Some("Bearer user:member");
    let (status, _, _) = call(&h.app, "GET", list, member, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let files = |body: &Value| -> Vec<String> {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| {
                format!(
                    "{}/{}",
                    b["id"].as_str().unwrap(),
                    b["file"].as_str().unwrap()
                )
            })
            .collect()
    };
    let (status, _, body) = call(&h.app, "GET", list, ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        files(&body),
        [format!("zzkeeping/{newer}"), format!("zzkeeping/{older}")]
    );
    assert!(body["items"][0]["bytes"].as_u64().unwrap() > 0);
    let one = format!("{list}?module=zzother");
    let (_, _, body) = call(&h.app, "GET", &one, ADMIN_USER, None).await;
    assert_eq!(files(&body), Vec::<String>::new());

    let gone = format!("/api/v1/services/zzkeeping/backups/{older}");
    let (status, _, _) = call(&h.app, "DELETE", &gone, member, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for (uri, expected) in [
        (
            "/api/v1/services/zzkeeping/backups/notes.txt",
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/v1/services/zzkeeping/backups/zzkeeping-1.dump",
            StatusCode::NOT_FOUND,
        ),
        (
            "/api/v1/services/%2E%2E/backups/..-1.dump",
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (status, _, answer) = call(&h.app, "DELETE", uri, ADMIN_USER, None).await;
        assert_eq!(status, expected, "{uri}: {answer}");
    }
    let (status, _, _) = call(&h.app, "DELETE", &gone, ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(
        !h.data
            .path()
            .join("backups/zzkeeping")
            .join(&older)
            .exists()
    );
    let (_, _, body) = call(&h.app, "GET", list, ADMIN_USER, None).await;
    assert_eq!(files(&body), [format!("zzkeeping/{newer}")]);
    let (status, _, _) = call(&h.app, "DELETE", &gone, ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let pool = h.state.db().unwrap().pool();
    assert_eq!(
        audited(pool, "services.backup_deleted").await,
        [("services:zzkeeping".to_owned(), json!({"file": older}))]
    );
    h.temp.drop().await;
}

#[tokio::test]
async fn a_server_without_backups_lists_none() {
    let Some(h) = harness().await else { return };
    let (status, _, body) = call(&h.app, "GET", "/api/v1/services/backups", ADMIN_USER, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"items": [], "next_cursor": null}));
    h.temp.drop().await;
}

#[tokio::test]
async fn a_set_secret_can_be_unset() {
    let Some(h) = harness().await else { return };
    let pool = h.state.db().unwrap().pool();
    let manifest = manifest("hello", &json!({"secrets": ["SIGNING_KEY"]}));
    store::save(pool, &manifest, &Source::Inline, 17991, None)
        .await
        .unwrap();
    store::set_status(pool, "hello", Status::Failed, "")
        .await
        .unwrap();
    store::put_secret(&h.state, "hello", "SIGNING_KEY", "mine")
        .await
        .unwrap();
    let uri = "/api/v1/services/hello/secrets/SIGNING_KEY";
    let (status, _, _) = call(
        &h.app,
        "DELETE",
        uri,
        Some("Bearer user:services:read"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, body) = call(
        &h.app,
        "DELETE",
        "/api/v1/services/hello/secrets/OTHER",
        ADMIN_USER,
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("unknown_secret"))
    );
    assert!(
        store::secret(&h.state, "hello", "SIGNING_KEY")
            .await
            .unwrap()
            .is_some()
    );
    let (status, _, view) = call(&h.app, "DELETE", uri, ADMIN_USER, None).await;
    assert_eq!((status, &view["id"]), (StatusCode::OK, &json!("hello")));
    assert_eq!(
        store::secret(&h.state, "hello", "SIGNING_KEY")
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        audited(pool, "services.secret_unset").await,
        [("services:hello".to_owned(), json!({"name": "SIGNING_KEY"}))]
    );
    h.temp.drop().await;
}
