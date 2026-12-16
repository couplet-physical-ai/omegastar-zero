//! Engines: programs a built-in module runs next to the server, such as the Tasks engine.
//! An engine has a database of its own, `<server database>_<module id>`, owned by a role of its own,
//! and its secrets live with the service modules' secrets. The `services.*` admin operations
//! (logs, backup, restore) reach an engine by its module id as they reach an installed service module.
//!
//! Engines and installed image modules run the same way:
//! a `ServiceSpec` started with [`serve`] on the server's `omz-runtime` backend, podman or K3s,
//! and reached at the address that [`address`] answers.

use std::fmt::{self, Debug, Formatter};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{PoisonError, RwLock};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use omz_runtime::{Backend, Endpoint, Policy, Runtime, RuntimeError, ServiceSpec};
use sqlx::{AssertSqlSafe, PgPool};
use url::Url;

use crate::database::{role_name, server_url};
use crate::manifest::is_module_id;
use crate::store;

/// The secret holding the password of an engine's database role.
pub const DATABASE_PASSWORD: &str = "DATABASE_PASSWORD";

/// What an engine's methods return.
pub type EngineFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

/// A built-in module's engine, as the admin operations see it.
pub trait Engine: Debug + Send + Sync {
    /// The module id, also the name of its secrets and the suffix of its database.
    fn id(&self) -> &'static str;
    /// Stops the engine and keeps its data.
    fn stop<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()>;
    /// Starts the engine again and waits until it answers.
    fn start<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()>;
    /// The last `lines` lines the engine wrote.
    fn logs<'a>(&'a self, state: &'a AppState, lines: u32) -> EngineFuture<'a, String>;
}

static ENGINES: RwLock<Vec<&'static dyn Engine>> = RwLock::new(Vec::new());

/// Makes `engine` known to the admin operations; a second engine with the same id replaces the first.
pub fn register(engine: &'static dyn Engine) {
    let mut engines = ENGINES.write().unwrap_or_else(PoisonError::into_inner);
    engines.retain(|known| known.id() != engine.id());
    engines.push(engine);
}

/// The engine of module `id`, when one is registered.
pub fn find(id: &str) -> Option<&'static dyn Engine> {
    ENGINES
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .find(|engine| engine.id() == id)
        .copied()
}

/// Starts `spec` on `runtime` unless `policy` keeps what runs, and answers where its port named `http` answers.
#[cfg_attr(test, mutants::skip)]
pub async fn serve(
    runtime: &Runtime,
    spec: &ServiceSpec,
    policy: Policy,
) -> Result<SocketAddr, RuntimeError> {
    runtime.ensure(spec, policy).await?;
    address(runtime, spec).await
}

/// Where the daemon reaches `spec`'s port named `http`; on K3s this creates or updates its Service.
#[cfg_attr(test, mutants::skip)]
pub async fn address(runtime: &Runtime, spec: &ServiceSpec) -> Result<SocketAddr, RuntimeError> {
    let endpoints = runtime.endpoints(spec).await?;
    http_addr(&endpoints).ok_or_else(|| RuntimeError::NoAddress {
        service: spec.name.clone(),
        what: "http port",
    })
}

/// The address of the port named `http`.
pub fn http_addr(endpoints: &[Endpoint]) -> Option<SocketAddr> {
    endpoints
        .iter()
        .find(|endpoint| endpoint.name == "http")
        .map(|endpoint| endpoint.addr)
}

/// An engine's database and the role that owns it.
#[derive(Clone, PartialEq, Eq)]
pub struct EngineDatabase {
    pub name: String,
    pub role: String,
    pub password: String,
}

impl Debug for EngineDatabase {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("EngineDatabase")
            .field("name", &self.name)
            .field("role", &self.role)
            .finish_non_exhaustive()
    }
}

impl EngineDatabase {
    /// The connection string, as the role, from the server's own: same host, port and TLS mode.
    pub fn url(&self, server: &Url) -> Option<Url> {
        let mut url = server.clone();
        let tls: Vec<(String, String)> = server
            .query_pairs()
            .filter(|(key, _)| key == "sslmode")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        url.set_query(None);
        if !tls.is_empty() {
            url.query_pairs_mut().extend_pairs(tls);
        }
        url.set_path(&self.name);
        url.set_username(&self.role).ok()?;
        url.set_password(Some(&self.password)).ok()?;
        Some(url)
    }
}

/// `<server database>_<id>` and its role, with the kept password; `None` before [`provision_database`].
pub async fn engine_database(state: &AppState, id: &str) -> Result<Option<EngineDatabase>> {
    let pool = state.db()?.pool();
    let server = current_database(pool).await?;
    let Some(password) = store::secret(state, id, DATABASE_PASSWORD).await? else {
        return Ok(None);
    };
    Ok(Some(EngineDatabase {
        name: database_name(&server, id),
        role: role_name(id, &server),
        password,
    }))
}

/// Creates the role and the database of `id`'s engine, or updates the role's password. Runs again safely.
pub async fn provision_database(state: &AppState, id: &str) -> Result<EngineDatabase> {
    if !is_module_id(id) {
        return Err(Error::BadRequest {
            code: "invalid_module_id",
            message: format!("{id} is not a module id"),
        });
    }
    let pool = state.db()?.pool();
    let server = current_database(pool).await?;
    let db = EngineDatabase {
        name: database_name(&server, id),
        role: role_name(id, &server),
        password: store::ensure_secret(state, id, DATABASE_PASSWORD).await?,
    };
    let (may_create_role, may_create_db): (bool, bool) = sqlx::query_as(
        "SELECT rolsuper OR rolcreaterole, rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_one(pool)
    .await?;
    if !(may_create_role && may_create_db) {
        return Err(cannot_provision(&db));
    }
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
            .bind(&db.role)
            .fetch_one(pool)
            .await?;
    let verb = if exists { "ALTER" } else { "CREATE" };
    let password = db.password.replace('\'', "''");
    run(
        pool,
        format!("{verb} ROLE {} LOGIN PASSWORD '{password}'", db.role),
    )
    .await?;
    run(pool, format!("GRANT {} TO CURRENT_USER", db.role)).await?;
    let created: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
            .bind(&db.name)
            .fetch_one(pool)
            .await?;
    if !created {
        run(
            pool,
            format!(
                "CREATE DATABASE {} OWNER {} ENCODING 'UTF8' TEMPLATE template0",
                quoted(&db.name),
                db.role
            ),
        )
        .await?;
    }
    Ok(db)
}

/// The server's connection string, which engine connection strings are made from.
pub fn server_connection(state: &AppState) -> Result<Url> {
    server_url(state)
}

pub(crate) fn database_name(server: &str, id: &str) -> String {
    format!("{server}_{id}")
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

async fn current_database(pool: &PgPool) -> Result<String> {
    Ok(sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await?)
}

async fn run(pool: &PgPool, sql: String) -> Result<()> {
    sqlx::query(AssertSqlSafe(sql)).execute(pool).await?;
    Ok(())
}

fn cannot_provision(db: &EngineDatabase) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "engine_database_unavailable",
        message: format!(
            "the server's database user may not create the role {} and the database {}",
            db.role, db.name
        ),
        hint: "Give the server's database user CREATEROLE and CREATEDB, then try again.",
    }
}

#[cfg(test)]
mod tests {
    use url::Url;

    use std::net::SocketAddr;

    use omz_runtime::Endpoint;

    use super::{EngineDatabase, database_name, find, http_addr, quoted, register};
    use crate::engines::{Engine, EngineFuture};
    use omz_core::AppState;

    #[derive(Debug)]
    struct Fake(&'static str, u8);

    impl Engine for Fake {
        fn id(&self) -> &'static str {
            self.0
        }
        fn stop<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn start<'a>(&'a self, _state: &'a AppState) -> EngineFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn logs<'a>(&'a self, _state: &'a AppState, lines: u32) -> EngineFuture<'a, String> {
            Box::pin(async move { Ok(format!("{} {} {lines}", self.0, self.1)) })
        }
    }

    static ONE: Fake = Fake("enginetest_one", 1);
    static AGAIN: Fake = Fake("enginetest_one", 2);
    static TWO: Fake = Fake("enginetest_two", 3);

    #[test]
    fn engines_are_found_by_id_and_replaced_by_a_second_registration() {
        register(&ONE);
        register(&TWO);
        register(&AGAIN);
        assert!(find("enginetest_none").is_none());
        let found = |id| find(id).map(|engine| format!("{engine:?}"));
        assert_eq!(
            found("enginetest_one").as_deref(),
            Some("Fake(\"enginetest_one\", 2)")
        );
        assert_eq!(
            found("enginetest_two").as_deref(),
            Some("Fake(\"enginetest_two\", 3)")
        );
    }

    #[test]
    fn the_url_swaps_database_and_credentials_and_keeps_only_tls() {
        let server = Url::parse(
            "postgres://omz:pw@db.example.com:5433/omz?sslmode=require&application_name=x",
        )
        .unwrap();
        let db = EngineDatabase {
            name: database_name("omz", "tasks"),
            role: "omz_svc_tasks_abc123".into(),
            password: "s3 cret".into(),
        };
        assert_eq!(
            db.url(&server).unwrap().as_str(),
            "postgres://omz_svc_tasks_abc123:s3%20cret@db.example.com:5433/omz_tasks?sslmode=require"
        );
        let plain = Url::parse("postgres://omz@127.0.0.1/omz").unwrap();
        assert_eq!(
            db.url(&plain).unwrap().as_str(),
            "postgres://omz_svc_tasks_abc123:s3%20cret@127.0.0.1/omz_tasks"
        );
        assert!(!format!("{db:?}").contains("s3 cret"));
    }

    #[test]
    fn the_http_port_is_where_a_service_answers() {
        let addr: SocketAddr = "10.43.0.9:17500".parse().unwrap();
        let other = Endpoint {
            name: "metrics".to_owned(),
            addr: "10.43.0.9:9000".parse().unwrap(),
        };
        let http = Endpoint {
            name: "http".to_owned(),
            addr,
        };
        assert_eq!(http_addr(&[other.clone(), http]), Some(addr));
        assert_eq!(http_addr(&[other]), None);
    }

    #[test]
    fn names_are_quoted_as_identifiers() {
        assert_eq!(quoted("omz_tasks"), "\"omz_tasks\"");
        assert_eq!(quoted("a\"b"), "\"a\"\"b\"");
    }
}
