//! A database per test, the platform router, and request helpers.
use std::env;
use std::str::FromStr;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode};
use std::future::ready;

use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db};
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use uuid::Uuid;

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
        let name = format!("omz_t_{}", Uuid::now_v7().simple());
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

pub(crate) struct App {
    pub(crate) state: AppState,
    router: Router,
}

pub(crate) async fn app(url: &str) -> App {
    let state = AppState::new(
        Config::default(),
        vec![omz_platform::spec()],
        setup_authenticator,
    )
    .unwrap();
    state
        .attach_db(Db::connect(url).await.unwrap())
        .await
        .unwrap();
    state.set_membership(directory).unwrap();
    let router = (omz_platform::spec().routes)(state.clone());
    App { state, router }
}

/// The person in group `/departments/Engineering`, with the email ada@example.com.
pub(crate) const ADA: Uuid = Uuid::from_u128(0xada);

/// [`ADA`] has an email and a group; everyone else has neither.
fn directory(_state: &AppState, person: Uuid) -> MembershipFuture<'_> {
    let found = if person == ADA {
        Membership {
            email: "ada@example.com".into(),
            groups: vec!["/departments/Engineering".into()],
        }
    } else {
        Membership::default()
    };
    Box::pin(ready(Ok(found)))
}

/// A session of [`ADA`] with no roles.
pub(crate) fn ada() -> Actor {
    Actor::User {
        id: ADA,
        email: "ada@example.com".into(),
        roles: Vec::new(),
    }
}

/// An API key of [`ADA`] with no scopes.
pub(crate) fn ada_key() -> Actor {
    Actor::ApiKey {
        key_id: Uuid::now_v7(),
        owner: ADA,
        scopes: Vec::new(),
    }
}

pub(crate) fn user(roles: &[&str]) -> Actor {
    Actor::User {
        id: Uuid::now_v7(),
        email: "someone@example.com".into(),
        roles: roles.iter().map(|r| (*r).to_owned()).collect(),
    }
}

pub(crate) const API: &str = "/api/v1/platform/apis";
pub(crate) const X: &str = "/api/v1/x/parts";

impl App {
    /// A request with a raw body; the answer's status, headers and bytes.
    pub(crate) async fn raw(
        &self,
        who: &Actor,
        method: &str,
        uri: &str,
        body: Option<(&str, Vec<u8>)>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some((content_type, bytes)) => {
                request = request.header("content-type", content_type);
                Body::from(bytes)
            }
            None => Body::empty(),
        };
        let mut request = request.body(body).unwrap();
        request.extensions_mut().insert(who.clone());
        let response = self.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = to_bytes(body, 1 << 24).await.unwrap();
        (parts.status, parts.headers, bytes.to_vec())
    }

    pub(crate) async fn send(
        &self,
        who: &Actor,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(uri);
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        let body = body.map_or_else(Body::empty, |b| Body::from(b.to_string()));
        let mut request = request.body(body).unwrap();
        request.extensions_mut().insert(who.clone());
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 22).await.unwrap();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::String(text)),
        )
    }

    pub(crate) async fn ok(
        &self,
        who: &Actor,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> Value {
        let (status, value) = self.send(who, method, uri, body).await;
        assert!(status.is_success(), "{method} {uri}: {status} {value}");
        value
    }

    pub(crate) async fn get(&self, who: &Actor, uri: &str) -> Value {
        self.ok(who, "GET", uri, None).await
    }

    pub(crate) async fn status(
        &self,
        who: &Actor,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> StatusCode {
        self.send(who, method, uri, body).await.0
    }

    /// The status and error code of a refused request.
    pub(crate) async fn refusal(
        &self,
        who: &Actor,
        method: &str,
        uri: &str,
        body: Value,
    ) -> (StatusCode, String) {
        let (status, error) = self.send(who, method, uri, Some(body)).await;
        (
            status,
            error["error"]["code"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        )
    }

    pub(crate) async fn columns(&self, table: &str) -> Vec<(String, String)> {
        sqlx::query_as(
            "SELECT column_name::text, data_type::text FROM information_schema.columns \
             WHERE table_schema = 'omz' AND table_name = $1 ORDER BY ordinal_position",
        )
        .bind(table)
        .fetch_all(self.state.db().unwrap().pool())
        .await
        .unwrap()
    }

    pub(crate) async fn actions(&self, like: &str) -> Vec<String> {
        sqlx::query_scalar("SELECT action FROM omz.audit_log WHERE target LIKE $1 ORDER BY id")
            .bind(like)
            .fetch_all(self.state.db().unwrap().pool())
            .await
            .unwrap()
    }
}
