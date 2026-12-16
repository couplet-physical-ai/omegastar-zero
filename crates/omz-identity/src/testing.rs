use std::env;
use std::str::FromStr;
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
use tower::ServiceExt;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::auth::{USERS, UserInfo};
use crate::kc::Enabled;
use crate::{authenticator, spec};

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL`.
pub(crate) struct TempDb {
    admin: PgPool,
    name: String,
    pub(crate) url: String,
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
            name,
            url: url.to_string(),
        })
    }

    pub(crate) async fn drop(self) {
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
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
