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
use std::path::Path;
use std::pin::Pin;
use std::sync::{PoisonError, RwLock};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use omz_runtime::{Backend, Endpoint, Policy, Runtime, RuntimeError, ServiceSpec};
use serde::Serialize;
use sqlx::postgres::PgSslMode;
use sqlx::{AssertSqlSafe, PgPool};
use tokio::fs;
use url::Url;
use utoipa::ToSchema;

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
    /// How the engine backs up data it keeps outside the server's PostgreSQL; `None`, the default, means
    /// its data is its own database there, which `services.backup` dumps.
    fn own_backup(&self) -> Option<&dyn OwnBackup> {
        None
    }
}

/// Backup and restore of an engine's data that the server's PostgreSQL does not hold, such as a database
/// of another kind inside the engine's own service.
pub trait OwnBackup: Send + Sync {
    /// Writes a backup of every piece of the engine's data to the new file `file`; the engine keeps running.
    fn backup<'a>(&'a self, state: &'a AppState, file: &'a Path) -> EngineFuture<'a, ()>;
    /// Replaces the engine's data with the backup in `file`, which [`OwnBackup::backup`] wrote, and leaves
    /// the engine running.
    fn restore<'a>(&'a self, state: &'a AppState, file: &'a Path) -> EngineFuture<'a, ()>;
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

/// Why each engine is not running, by module id: the error of its last pass, until a pass succeeds.
static PROBLEMS: RwLock<Vec<(String, EngineProblem)>> = RwLock::new(Vec::new());

/// What kept an engine from running on its last pass, such as a database user without `CREATEROLE`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct EngineProblem {
    /// The error code, such as `engine_database_unavailable`.
    pub code: String,
    pub message: String,
    /// What an admin does about it.
    pub hint: String,
}

/// Keeps how the last pass of `id`'s engine ended, for its status: the error, or nothing once it worked.
pub fn note_pass<T>(id: &str, result: &Result<T>) {
    let mut problems = PROBLEMS.write().unwrap_or_else(PoisonError::into_inner);
    problems.retain(|(known, _)| known != id);
    if let Err(error) = result {
        let detail = error.body().error;
        problems.push((
            id.to_owned(),
            EngineProblem {
                code: detail.code,
                message: detail.message,
                hint: detail.hint,
            },
        ));
    }
}

/// Why `id`'s engine did not run on its last pass; `None` when it ran or has not tried.
pub fn problem(id: &str) -> Option<EngineProblem> {
    PROBLEMS
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .find(|(known, _)| known == id)
        .map(|(_, problem)| problem.clone())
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
    /// The connection string for node-postgres: [`Self::url`] with the parameters of `tls`.
    pub fn node_postgres_url(&self, server: &Url, tls: &EngineTls, ca_file: &str) -> Option<Url> {
        let mut url = self.url(server)?;
        url.set_query(None);
        url.query_pairs_mut()
            .extend_pairs(tls.node_postgres(ca_file));
        Some(url)
    }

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

/// How an engine reaches PostgreSQL over TLS, from the server's own connection:
/// its `sslmode`, whether the connection uses TLS, and the root certificate it names.
/// libpq and sqlx read [`EngineDatabase::url`] the way the server does.
/// node-postgres reads `prefer` and `require` as `verify-full`,
/// so an engine on it takes its parameters from [`EngineTls::node_postgres`].
#[derive(Clone, PartialEq, Eq)]
pub enum EngineTls {
    /// No TLS: the server's mode is `disable`, or `allow` or `prefer` against a PostgreSQL without TLS.
    Off,
    /// TLS, the certificate unchecked, as libpq's `prefer` and `require` without a root certificate.
    NoVerify,
    /// TLS with the certificate checked against `ca` (the system's roots when `None`).
    /// `host` also checks that the certificate names the host, as `verify-full` does.
    Verify { ca: Option<String>, host: bool },
}

impl Debug for EngineTls {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Off => f.write_str("Off"),
            Self::NoVerify => f.write_str("NoVerify"),
            Self::Verify { ca, host } => f
                .debug_struct("Verify")
                .field("ca", &ca.is_some())
                .field("host", host)
                .finish(),
        }
    }
}

/// What the server's own connection to PostgreSQL turned out to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wire {
    Tls,
    Plain,
}

impl EngineTls {
    /// What libpq does with the server's `mode` and root certificate `ca` over `wire`.
    pub fn of(mode: PgSslMode, wire: Wire, ca: Option<String>) -> Self {
        match mode {
            PgSslMode::Disable => Self::Off,
            PgSslMode::Allow | PgSslMode::Prefer if wire == Wire::Plain => Self::Off,
            PgSslMode::Allow | PgSslMode::Prefer => Self::NoVerify,
            PgSslMode::Require if ca.is_none() => Self::NoVerify,
            PgSslMode::Require | PgSslMode::VerifyCa => Self::Verify { ca, host: false },
            PgSslMode::VerifyFull => Self::Verify { ca, host: true },
        }
    }

    /// The query parameters that give node-postgres this TLS.
    /// The engine first writes the root certificate to `ca_file` inside its container.
    pub fn node_postgres(&self, ca_file: &str) -> Vec<(&'static str, String)> {
        let mode = |value: &str| ("sslmode", value.to_owned());
        match self {
            Self::Off => vec![mode("disable")],
            Self::NoVerify => vec![mode("no-verify")],
            Self::Verify { ca: None, .. } => vec![mode("verify-full")],
            Self::Verify {
                ca: Some(_),
                host: true,
            } => {
                vec![mode("verify-full"), ("sslrootcert", ca_file.to_owned())]
            }
            Self::Verify {
                ca: Some(_),
                host: false,
            } => vec![
                ("uselibpqcompat", "true".to_owned()),
                mode("verify-ca"),
                ("sslrootcert", ca_file.to_owned()),
            ],
        }
    }

    /// The query parameters that give a libpq-style driver this TLS: libpq itself, sqlx, pgx, JDBC, asyncpg,
    /// Prisma or postgres.js, which encrypt without checking the certificate on `require`.
    /// The driver reads the root certificate from `ca_file`.
    pub fn libpq(&self, ca_file: &str) -> Vec<(&'static str, String)> {
        let mode = |value: &str| ("sslmode", value.to_owned());
        let checked = |host: bool| mode(if host { "verify-full" } else { "verify-ca" });
        match self {
            Self::Off => vec![mode("disable")],
            Self::NoVerify => vec![mode("require")],
            Self::Verify { ca: None, host } => vec![checked(*host)],
            Self::Verify { ca: Some(_), host } => {
                vec![checked(*host), ("sslrootcert", ca_file.to_owned())]
            }
        }
    }

    /// The root certificate the engine needs, in PEM.
    pub fn ca(&self) -> Option<&str> {
        match self {
            Self::Verify { ca, .. } => ca.as_deref(),
            Self::Off | Self::NoVerify => None,
        }
    }
}

/// The server's database TLS, for its engines.
#[cfg_attr(test, mutants::skip)]
pub async fn database_tls(state: &AppState) -> Result<EngineTls> {
    let pool = state.db()?.pool();
    let options = pool.connect_options();
    let tls: bool = sqlx::query_scalar(
        "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
    )
    .fetch_one(pool)
    .await?;
    let ca = match root_certificate(&server_url(state)?) {
        Some(RootCertificate::Inline(pem)) => Some(pem),
        Some(RootCertificate::File(path)) => Some(fs::read_to_string(&path).await.map_err(
            |error| Error::Domain {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "engine_database_unavailable",
                message: format!("cannot read the database's root certificate {path}: {error}"),
                hint: "Check sslrootcert in [database] url of server.toml.",
            },
        )?),
        None => None,
    };
    let wire = if tls { Wire::Tls } else { Wire::Plain };
    Ok(EngineTls::of(options.get_ssl_mode(), wire, ca))
}

/// Where the server's connection finds its root certificate.
#[derive(Debug, PartialEq, Eq)]
enum RootCertificate {
    File(String),
    Inline(String),
}

/// The `sslrootcert` of the server's connection string, which sqlx writes as `file: <path>` or the PEM itself.
fn root_certificate(server: &Url) -> Option<RootCertificate> {
    let (_, value) = server.query_pairs().find(|(key, _)| key == "sslrootcert")?;
    Some(match value.strip_prefix("file: ") {
        Some(path) => RootCertificate::File(path.to_owned()),
        None => RootCertificate::Inline(value.into_owned()),
    })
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
    if let Some(missing) = missing_privileges((may_create_role, may_create_db)) {
        return Err(cannot_provision(&db, missing));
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

/// What the server's database user lacks to make an engine's database, from whether it may create
/// roles and databases; `None` when it lacks nothing.
const fn missing_privileges(may: (bool, bool)) -> Option<&'static str> {
    match may {
        (true, true) => None,
        (false, false) => Some("CREATEROLE and CREATEDB"),
        (false, true) => Some("CREATEROLE"),
        (true, false) => Some("CREATEDB"),
    }
}

/// The error for a database user who lacks `missing` to make `db`.
fn cannot_provision(db: &EngineDatabase, missing: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "engine_database_unavailable",
        message: format!(
            "the server's database user has no {missing}, so it cannot create the role {} and the database {}",
            db.role, db.name
        ),
        hint: "Give the server's database user CREATEROLE and CREATEDB (ALTER ROLE <user> CREATEROLE CREATEDB); the server tries again within a minute.",
    }
}

#[cfg(test)]
mod tests {
    use url::Url;

    use std::net::SocketAddr;

    use omz_runtime::Endpoint;

    use sqlx::postgres::PgSslMode;

    use url::form_urlencoded::byte_serialize;

    use super::{
        EngineDatabase, EngineTls, RootCertificate, Wire, cannot_provision, database_name, find,
        http_addr, missing_privileges, note_pass, problem, quoted, register, root_certificate,
    };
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
        assert!(TWO.own_backup().is_none());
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

    const PEM: &str = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

    #[test]
    fn engines_follow_libpq_on_tls() {
        let ca = || Some(PEM.to_owned());
        for (mode, wire, ca, expected) in [
            (PgSslMode::Disable, Wire::Tls, None, EngineTls::Off),
            (PgSslMode::Disable, Wire::Plain, ca(), EngineTls::Off),
            (PgSslMode::Allow, Wire::Plain, None, EngineTls::Off),
            (PgSslMode::Prefer, Wire::Plain, None, EngineTls::Off),
            (PgSslMode::Allow, Wire::Tls, None, EngineTls::NoVerify),
            (PgSslMode::Prefer, Wire::Tls, None, EngineTls::NoVerify),
            (PgSslMode::Prefer, Wire::Tls, ca(), EngineTls::NoVerify),
            (PgSslMode::Require, Wire::Tls, None, EngineTls::NoVerify),
            (
                PgSslMode::Require,
                Wire::Tls,
                ca(),
                EngineTls::Verify {
                    ca: ca(),
                    host: false,
                },
            ),
            (
                PgSslMode::VerifyCa,
                Wire::Tls,
                ca(),
                EngineTls::Verify {
                    ca: ca(),
                    host: false,
                },
            ),
            (
                PgSslMode::VerifyCa,
                Wire::Tls,
                None,
                EngineTls::Verify {
                    ca: None,
                    host: false,
                },
            ),
            (
                PgSslMode::VerifyFull,
                Wire::Tls,
                ca(),
                EngineTls::Verify {
                    ca: ca(),
                    host: true,
                },
            ),
            (
                PgSslMode::VerifyFull,
                Wire::Tls,
                None,
                EngineTls::Verify {
                    ca: None,
                    host: true,
                },
            ),
        ] {
            assert_eq!(EngineTls::of(mode, wire, ca), expected, "{mode:?} {wire:?}");
        }
    }

    #[test]
    fn node_postgres_gets_a_mode_it_does_not_verify_unless_the_server_does() {
        let file = "/tmp/ca.pem";
        let params = |tls: &EngineTls| {
            tls.node_postgres(file)
                .into_iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("&")
        };
        let ca = || Some(PEM.to_owned());
        assert_eq!(params(&EngineTls::Off), "sslmode=disable");
        assert_eq!(params(&EngineTls::NoVerify), "sslmode=no-verify");
        let system = EngineTls::Verify {
            ca: None,
            host: false,
        };
        assert_eq!(params(&system), "sslmode=verify-full");
        let full = EngineTls::Verify {
            ca: ca(),
            host: true,
        };
        assert_eq!(params(&full), "sslmode=verify-full&sslrootcert=/tmp/ca.pem");
        let chain = EngineTls::Verify {
            ca: ca(),
            host: false,
        };
        assert_eq!(
            params(&chain),
            "uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/tmp/ca.pem"
        );
        assert_eq!(chain.ca(), Some(PEM));
        assert_eq!(system.ca(), None);
        assert_eq!(EngineTls::NoVerify.ca(), None);
        assert_eq!(EngineTls::Off.ca(), None);
        assert_eq!(format!("{full:?}"), "Verify { ca: true, host: true }");
        assert_eq!(format!("{:?}", EngineTls::Off), "Off");
        assert_eq!(format!("{:?}", EngineTls::NoVerify), "NoVerify");
    }

    #[test]
    fn the_last_pass_of_an_engine_is_its_problem_until_one_works() {
        let db = EngineDatabase {
            name: "omz_zzpass".to_owned(),
            role: "omz_svc_zzpass_abc123".to_owned(),
            password: "pw".to_owned(),
        };
        assert_eq!(problem("zzpass"), None);
        assert_eq!(missing_privileges((true, true)), None);
        let missing = |may| missing_privileges(may).unwrap();
        note_pass::<()>(
            "zzpass",
            &Err(cannot_provision(&db, missing((false, true)))),
        );
        note_pass::<()>(
            "zzother",
            &Err(cannot_provision(&db, missing((true, false)))),
        );
        let found = problem("zzpass").unwrap();
        assert_eq!(found.code, "engine_database_unavailable");
        assert_eq!(
            found.message,
            "the server's database user has no CREATEROLE, so it cannot create the role omz_svc_zzpass_abc123 and the database omz_zzpass"
        );
        assert!(found.hint.contains("ALTER ROLE"), "{}", found.hint);
        assert!(problem("zzother").unwrap().message.contains("no CREATEDB,"));
        note_pass("zzpass", &Ok(()));
        assert_eq!(problem("zzpass"), None);
        assert!(problem("zzother").is_some());
        let both = cannot_provision(&db, missing((false, false)))
            .body()
            .error
            .message;
        assert!(both.contains("no CREATEROLE and CREATEDB,"), "{both}");
    }

    #[test]
    fn libpq_drivers_get_require_unless_the_server_checks_the_certificate() {
        let params = |tls: &EngineTls| {
            tls.libpq("/tmp/ca.pem")
                .into_iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("&")
        };
        let ca = || Some(PEM.to_owned());
        assert_eq!(params(&EngineTls::Off), "sslmode=disable");
        assert_eq!(params(&EngineTls::NoVerify), "sslmode=require");
        let system = |host| EngineTls::Verify { ca: None, host };
        assert_eq!(params(&system(false)), "sslmode=verify-ca");
        assert_eq!(params(&system(true)), "sslmode=verify-full");
        let own = |host| EngineTls::Verify { ca: ca(), host };
        assert_eq!(
            params(&own(false)),
            "sslmode=verify-ca&sslrootcert=/tmp/ca.pem"
        );
        assert_eq!(
            params(&own(true)),
            "sslmode=verify-full&sslrootcert=/tmp/ca.pem"
        );
    }

    #[test]
    fn the_root_certificate_is_a_file_or_inline() {
        let url = |query: &str| Url::parse(&format!("postgres://db/omz?{query}")).unwrap();
        assert_eq!(
            root_certificate(&url(
                "sslmode=verify-full&sslrootcert=file%3A+%2Fetc%2Fca.pem"
            )),
            Some(RootCertificate::File("/etc/ca.pem".to_owned()))
        );
        let inline = url(&format!(
            "sslrootcert={}",
            byte_serialize(PEM.as_bytes()).collect::<String>()
        ));
        assert_eq!(
            root_certificate(&inline),
            Some(RootCertificate::Inline(PEM.to_owned()))
        );
        assert_eq!(root_certificate(&url("sslmode=prefer")), None);
    }

    #[test]
    fn node_postgres_urls_carry_only_the_tls_parameters() {
        let db = EngineDatabase {
            name: "omz_tasks".to_owned(),
            role: "omz_svc_tasks_abc123".to_owned(),
            password: "pw".to_owned(),
        };
        let server = Url::parse(
            "postgres://omz:x@127.0.0.1:5432/omz?sslmode=prefer&statement-cache-capacity=100",
        )
        .unwrap();
        assert_eq!(
            db.node_postgres_url(&server, &EngineTls::NoVerify, "/ca")
                .unwrap()
                .as_str(),
            "postgres://omz_svc_tasks_abc123:pw@127.0.0.1:5432/omz_tasks?sslmode=no-verify"
        );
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
