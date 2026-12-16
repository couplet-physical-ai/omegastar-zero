use std::env;
use std::str::FromStr;
use std::thread;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use omz_core::module::ModuleSpec;
use omz_core::{AppState, Config, Db};
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::net::TcpListener;
use tokio::runtime::Builder as RuntimeBuilder;
use tower::ServiceExt;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::auth::{USERS, UserInfo};
use crate::kc::Enabled;
use crate::{authenticator, spec};

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL`.
/// `drop().await` removes it. When a test panics first, `Drop` does it,
/// so failing tests and mutation runs leave nothing behind on the PostgreSQL server.
pub(crate) struct TempDb {
    admin: PgPool,
    base: String,
    name: String,
    pub(crate) url: String,
    removed: bool,
}

async fn remove_database(admin: &PgPool, name: &str) -> Result<(), sqlx::Error> {
    sqlx::query(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {name} WITH (FORCE)"
    )))
    .execute(admin)
    .await
    .map(|_| ())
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
    pub(crate) async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_ti_{}", Uuid::now_v7().simple());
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

    pub(crate) async fn drop(mut self) {
        remove_database(&self.admin, &self.name).await.unwrap();
        self.removed = true;
    }
}

pub(crate) fn people() -> ModuleSpec {
    ModuleSpec {
        id: "people",
        name: "People",
        default_enabled: true,
        migrator: None,
        routes: |_| Router::new(),
        openapi: OpenApi::default,
    }
}

/// A state with the Access, People and Notify modules, attached to `db`.
pub(crate) async fn state(config: Config, db: &TempDb) -> AppState {
    state_with(config, db, vec![spec(), people(), omz_notify::spec()]).await
}

/// A state with only `modules`, whose permissions then make up the roles.
pub(crate) async fn state_with(config: Config, db: &TempDb, modules: Vec<ModuleSpec>) -> AppState {
    let state = AppState::new(config, modules, authenticator()).unwrap();
    state
        .attach_db(Db::connect(&db.url).await.unwrap())
        .await
        .unwrap();
    state
}

/// The module's routes behind the authenticator, as the server mounts them.
pub(crate) fn app(state: &AppState) -> Router {
    (spec().routes)(state.clone()).layer(from_fn_with_state(state.clone(), authenticate))
}

async fn authenticate(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    match (state.authenticator())(&state, request.headers()).await {
        Ok(actor) => {
            request.extensions_mut().insert(actor);
            next.run(request).await
        }
        Err(error) => error.into_response(),
    }
}

/// Serves `router` on a free local port and returns its `http://` origin.
pub(crate) async fn serve(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

/// Puts a user in the one-minute cache, as if Keycloak had just been asked.
pub(crate) fn remember(id: Uuid, roles: &[&str], enabled: Enabled) {
    USERS.put(
        id.to_string(),
        UserInfo {
            email: format!("{}@example.com", id.simple()),
            name: "Ada Lovelace".to_owned(),
            enabled: enabled == Enabled::Yes,
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
            photo: true,
        },
        Instant::now() + Duration::from_secs(600),
    );
}

pub(crate) async fn call(
    app: &Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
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
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, headers, value)
}

#[tokio::test]
async fn a_test_that_stops_early_leaves_no_database_behind() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let (admin, name) = (db.admin.clone(), db.name.clone());
    drop(db);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_database WHERE datname = $1")
        .bind(&name)
        .fetch_one(&admin)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn a_finished_test_removes_its_database() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let (admin, name) = (db.admin.clone(), db.name.clone());
    db.drop().await;
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_database WHERE datname = $1")
        .bind(&name)
        .fetch_one(&admin)
        .await
        .unwrap();
    assert_eq!(left, 0);
}
