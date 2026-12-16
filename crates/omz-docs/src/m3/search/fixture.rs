//! Test databases for the knowledge features: a migrated state, people, spaces with grants and pages with text.

use std::env;
use std::str::FromStr;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::response::Response;
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::{Authenticator, setup_authenticator};
use omz_core::{Actor, AppState, Config, Db, ModuleSpec};
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use uuid::Uuid;

use crate::caller::{Caller, Origin};

pub(crate) const ANA: Uuid = Uuid::from_u128(0xa1);
pub(crate) const BO: Uuid = Uuid::from_u128(0xb2);
pub(crate) const CHEN: Uuid = Uuid::from_u128(0xc3);
/// Inactive.
pub(crate) const GONE: Uuid = Uuid::from_u128(0xe5);
pub(crate) const RW: [&str; 2] = ["docs:read", "docs:write"];

pub(crate) struct TestDb {
    admin: PgPool,
    name: String,
    pub(crate) state: AppState,
}

impl TestDb {
    /// A fresh migrated database with Ana, Bo, Chen and an inactive person; `None` without a test server.
    pub(crate) async fn create() -> Option<Self> {
        Self::create_with(Config::default(), "").await
    }

    /// As [`TestDb::create`], running `before` (SQL) ahead of the migrations.
    pub(crate) async fn create_with(config: Config, before: &str) -> Option<Self> {
        Self::create_authed(config, before, setup_authenticator).await
    }

    /// As [`TestDb::create_with`], checking credentials with `auth`.
    pub(crate) async fn create_authed(
        config: Config,
        before: &str,
        auth: Authenticator,
    ) -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_docs_k_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy()
            .to_string();
        if !before.is_empty() {
            let pool = PgPool::connect(&url).await.unwrap();
            sqlx::raw_sql(AssertSqlSafe(before.to_owned()))
                .execute(&pool)
                .await
                .unwrap();
            pool.close().await;
        }
        let state = AppState::new(config, modules(), auth).unwrap();
        state
            .attach_db(Db::connect(&url).await.unwrap())
            .await
            .unwrap();
        state.set_membership(membership).unwrap();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name, active) \
             SELECT id, lower(name) || '@example.org', name, active \
             FROM unnest($1::uuid[], $2::text[], $3::bool[]) AS t(id, name, active)",
        )
        .bind(vec![ANA, BO, CHEN, GONE])
        .bind(vec!["Ana", "Bo", "Chen", "Gone"])
        .bind(vec![true, true, true, false])
        .execute(&admin_pool(&state))
        .await
        .unwrap();
        Some(Self { admin, name, state })
    }

    pub(crate) fn pool(&self) -> PgPool {
        admin_pool(&self.state)
    }

    pub(crate) async fn close(self) {
        self.state.db().unwrap().pool().close().await;
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }

    /// A team space keyed `key` with these grants (principal, level 1 to 4).
    pub(crate) async fn space(&self, key: &str, grants: &[(&str, i16)]) -> Space {
        let acl = self.acl(grants).await;
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO omz.docs_spaces (key, name, acl_id) VALUES ($1, $1 || ' space', $2) RETURNING id",
        )
        .bind(key)
        .bind(acl)
        .fetch_one(&self.pool())
        .await
        .unwrap();
        Space { id, acl }
    }

    /// A new access list holding `grants`.
    pub(crate) async fn acl(&self, grants: &[(&str, i16)]) -> Uuid {
        let acl: Uuid = sqlx::query_scalar("INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id")
            .fetch_one(&self.pool())
            .await
            .unwrap();
        for (principal, level) in grants {
            sqlx::query(
                "INSERT INTO omz.docs_acl_grants (acl_id, principal, level) VALUES ($1, $2, $3)",
            )
            .bind(acl)
            .bind(principal)
            .bind(level)
            .execute(&self.pool())
            .await
            .unwrap();
        }
        acl
    }

    /// A page in `space` (its list) with `title` and body `text`, created by Ana.
    pub(crate) async fn page(&self, space: &Space, title: &str, text: &str) -> Uuid {
        self.page_in(space, space.acl, None, (title, text)).await
    }

    /// A page under `parent`, governed by `acl`.
    pub(crate) async fn page_in(
        &self,
        space: &Space,
        acl: Uuid,
        parent: Option<Uuid>,
        (title, text): (&str, &str),
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, content_text, acl_id, own_acl, \
                                         created_by, owner_id) \
             VALUES ($1, $2, 'a' || (SELECT count(*) FROM omz.docs_pages), $3, $4, $5, $5 <> $6, $7, $7) \
             RETURNING id",
        )
        .bind(space.id)
        .bind(parent)
        .bind(title)
        .bind(text)
        .bind(acl)
        .bind(space.acl)
        .bind(ANA)
        .fetch_one(&self.pool())
        .await
        .unwrap()
    }

    pub(crate) async fn exec(&self, sql: &str) {
        sqlx::raw_sql(AssertSqlSafe(sql.to_owned()))
            .execute(&self.pool())
            .await
            .unwrap();
    }

    pub(crate) async fn caller(&self, id: Uuid, roles: &[&str]) -> Caller {
        Caller::resolve_fresh(&self.state, &user(id, roles), Origin::Direct)
            .await
            .unwrap()
    }

    /// The module's router, answering as `actor`.
    pub(crate) fn router(&self) -> Router {
        (crate::spec().routes)(self.state.clone())
    }

    /// `request` as `actor`, the whole response.
    pub(crate) async fn respond(&self, actor: Actor, mut request: Request<Body>) -> Response {
        request.extensions_mut().insert(actor);
        self.router().oneshot(request).await.unwrap()
    }

    /// `request` as `actor`: the status and the JSON body (null when empty or not JSON).
    pub(crate) async fn call(&self, actor: Actor, request: Request<Body>) -> (StatusCode, Value) {
        let response = self.respond(actor, request).await;
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// `GET path` as `actor`.
    pub(crate) async fn get(&self, actor: Actor, path: &str) -> (StatusCode, Value) {
        self.call(actor, Request::get(path).body(Body::empty()).unwrap())
            .await
    }
}

fn admin_pool(state: &AppState) -> PgPool {
    state.db().unwrap().pool().clone()
}

/// A space's id and its access list.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Space {
    pub(crate) id: Uuid,
    pub(crate) acl: Uuid,
}

fn modules() -> Vec<ModuleSpec> {
    vec![
        omz_identity::spec(),
        omz_people::spec(),
        omz_notify::spec(),
        crate::spec(),
    ]
}

fn membership(_: &AppState, _person: Uuid) -> MembershipFuture<'_> {
    Box::pin(async move {
        Ok(Membership {
            email: String::new(),
            groups: Vec::new(),
        })
    })
}

pub(crate) fn user(id: Uuid, roles: &[&str]) -> Actor {
    Actor::User {
        id,
        email: String::new(),
        roles: roles.iter().map(|role| (*role).to_owned()).collect(),
    }
}

pub(crate) fn person(id: Uuid) -> String {
    format!("person:{id}")
}
