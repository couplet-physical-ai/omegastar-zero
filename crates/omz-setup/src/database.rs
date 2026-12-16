//! The user's PostgreSQL: checking the connection string and preparing the schemas every component uses.

use std::fmt;
use std::str::FromStr;
use std::time::Duration;

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use sqlx::postgres::{PgConnectOptions, PgConnection};
use sqlx::{ConnectOptions, Connection};
use tokio::time::timeout;
use url::Url;

use crate::SetupError;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Zulip 11 needs PostgreSQL 14 or newer.
const MIN_VERSION: i32 = 140_000;
/// Roughly what the services hold at once, plus the daemon's pool.
const WANTED_CONNECTIONS: i32 = 60;
/// Everything but the unreserved characters of RFC 3986.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// A parsed `postgres://` connection string, in the shapes each service wants it.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Dsn {
    pub(crate) url: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) user: String,
    pub(crate) password: String,
    pub(crate) database: String,
    pub(crate) sslmode: Option<String>,
}

impl fmt::Debug for Dsn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Dsn({}@{}:{}/{})",
            self.user, self.host, self.port, self.database
        )
    }
}

fn decode(text: &str) -> String {
    percent_decode_str(text).decode_utf8_lossy().into_owned()
}

fn encode(text: &str) -> String {
    utf8_percent_encode(text, COMPONENT).to_string()
}

impl Dsn {
    pub(crate) fn parse(text: &str) -> Result<Self, SetupError> {
        let invalid = |reason| SetupError::DatabaseUrl { reason };
        let url = Url::parse(text.trim()).map_err(SetupError::DatabaseUrlSyntax)?;
        if !matches!(url.scheme(), "postgres" | "postgresql") {
            return Err(invalid("the scheme must be postgres://"));
        }
        let host = url
            .host_str()
            .filter(|host| !host.is_empty())
            .ok_or(invalid("no host"))?;
        if url.username().is_empty() {
            return Err(invalid("no user"));
        }
        let database = decode(url.path().trim_start_matches('/'));
        if database.is_empty() || database.contains('/') {
            return Err(invalid("no database name"));
        }
        let sslmode = url
            .query_pairs()
            .find(|(key, _)| key == "sslmode")
            .map(|(_, value)| value.into_owned());
        Ok(Self {
            url: text.trim().to_owned(),
            host: host.to_owned(),
            port: url.port().unwrap_or(5432),
            user: decode(url.username()),
            password: decode(url.password().unwrap_or_default()),
            database,
            sslmode,
        })
    }

    pub(crate) fn jdbc_url(&self) -> String {
        let base = format!(
            "jdbc:postgresql://{}:{}/{}",
            self.host, self.port, self.database
        );
        match &self.sslmode {
            Some(mode) => format!("{base}?sslmode={mode}"),
            None => base,
        }
    }

    /// Pins Vaultwarden's tables to the `vault` schema with a startup option.
    pub(crate) fn vaultwarden_url(&self) -> String {
        let ssl = self
            .sslmode
            .as_ref()
            .map(|mode| format!("&sslmode={mode}"))
            .unwrap_or_default();
        format!(
            "postgresql://{}:{}@{}:{}/{}?options=-c%20search_path%3Dvault{ssl}",
            encode(&self.user),
            encode(&self.password),
            self.host,
            self.port,
            encode(&self.database),
        )
    }
}

/// Checks that the role may create schemas on a recent enough server, then creates the schemas.
/// Returns a one-line description, with a warning when `max_connections` is low.
pub(crate) async fn prepare(dsn: &Dsn) -> Result<String, SetupError> {
    let options = PgConnectOptions::from_str(&dsn.url)
        .map_err(SetupError::DatabaseConnect)?
        .disable_statement_logging();
    let mut conn = timeout(CONNECT_TIMEOUT, PgConnection::connect_with(&options))
        .await
        .map_err(|source| SetupError::DatabaseTimeout {
            seconds: CONNECT_TIMEOUT.as_secs(),
            source,
        })?
        .map_err(SetupError::DatabaseConnect)?;
    let (user, database, version, version_num, max_connections, can_create, encoding): (
        String,
        String,
        String,
        i32,
        i32,
        bool,
        String,
    ) = sqlx::query_as(
        "SELECT current_user::text, current_database()::text, current_setting('server_version'), \
         current_setting('server_version_num')::int, current_setting('max_connections')::int, \
         has_database_privilege(current_user, current_database(), 'CREATE'), \
         (SELECT pg_encoding_to_char(encoding)::text FROM pg_database WHERE datname = current_database())",
    )
    .fetch_one(&mut conn)
    .await
    .map_err(SetupError::DatabaseConnect)?;
    let version = version
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_owned();
    check_version(version_num, &version)?;
    check_encoding(&encoding, &database)?;
    if !can_create {
        return Err(SetupError::DatabaseCheck {
            code: "database_no_create",
            message: format!("role {user} may not create schemas in database {database}"),
        });
    }
    sqlx::raw_sql(
        "CREATE SCHEMA IF NOT EXISTS omz; CREATE SCHEMA IF NOT EXISTS keycloak; \
         CREATE SCHEMA IF NOT EXISTS vault; CREATE SCHEMA IF NOT EXISTS zulip;",
    )
    .execute(&mut conn)
    .await
    .map_err(SetupError::DatabaseConnect)?;
    conn.close().await.map_err(SetupError::DatabaseConnect)?;
    let detail = format!("PostgreSQL {version}, database {database} as {user}");
    Ok(match connections_warning(max_connections) {
        Some(warning) => format!("{detail}; {warning}"),
        None => detail,
    })
}

fn check_version(version_num: i32, version: &str) -> Result<(), SetupError> {
    if version_num < MIN_VERSION {
        return Err(SetupError::DatabaseCheck {
            code: "database_too_old",
            message: format!("PostgreSQL {version} is too old; 14 or newer is needed"),
        });
    }
    Ok(())
}

/// The services store text in every language, which only a UTF-8 database holds.
fn check_encoding(encoding: &str, database: &str) -> Result<(), SetupError> {
    if encoding == "UTF8" {
        return Ok(());
    }
    Err(SetupError::DatabaseCheck {
        code: "database_not_utf8",
        message: format!(
            "database {database} uses the {encoding} encoding, but UTF-8 is needed. A cluster created without a locale \
             defaults to SQL_ASCII. Create a new database with: CREATE DATABASE {database}_utf8 OWNER <user> \
             ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0; then give setup its URL"
        ),
    })
}

fn connections_warning(max_connections: i32) -> Option<String> {
    (max_connections < WANTED_CONNECTIONS).then(|| {
        format!(
            "warning: max_connections is {max_connections}, the services need about {WANTED_CONNECTIONS}"
        )
    })
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;

    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use uuid::Uuid;

    use super::{Dsn, check_encoding, check_version, connections_warning, prepare};
    use crate::SetupError;

    #[test]
    fn parses_and_reshapes_the_connection_string() {
        let dsn =
            Dsn::parse(" postgres://omz%40x:p%2Fw%3Ad@db.internal:6543/omz_db?sslmode=require ")
                .unwrap();
        assert_eq!(dsn.host, "db.internal");
        assert_eq!(dsn.port, 6543);
        assert_eq!(dsn.user, "omz@x");
        assert_eq!(dsn.password, "p/w:d");
        assert_eq!(dsn.database, "omz_db");
        assert_eq!(dsn.sslmode.as_deref(), Some("require"));
        assert_eq!(
            dsn.jdbc_url(),
            "jdbc:postgresql://db.internal:6543/omz_db?sslmode=require"
        );
        assert_eq!(
            dsn.vaultwarden_url(),
            "postgresql://omz%40x:p%2Fw%3Ad@db.internal:6543/omz_db?options=-c%20search_path%3Dvault&sslmode=require"
        );
        assert!(!format!("{dsn:?}").contains("p/w"));

        let plain = Dsn::parse("postgresql://u:pw@10.0.0.9/omz").unwrap();
        assert_eq!(plain.port, 5432);
        assert_eq!(plain.sslmode, None);
        assert_eq!(plain.jdbc_url(), "jdbc:postgresql://10.0.0.9:5432/omz");
        assert_eq!(
            plain.vaultwarden_url(),
            "postgresql://u:pw@10.0.0.9:5432/omz?options=-c%20search_path%3Dvault"
        );
    }

    #[test]
    fn debug_output_hides_the_password() {
        let dsn = Dsn::parse("postgres://omz:s3cret@db.example.com:6432/work").unwrap();
        assert_eq!(format!("{dsn:?}"), "Dsn(omz@db.example.com:6432/work)");
    }

    #[test]
    fn old_servers_and_few_connections_are_reported() {
        assert!(check_version(140_000, "14.0").is_ok());
        assert!(matches!(
            check_version(139_999, "13.9"),
            Err(SetupError::DatabaseCheck {
                code: "database_too_old",
                ..
            })
        ));
        assert!(check_encoding("UTF8", "omz").is_ok());
        for other in ["SQL_ASCII", "LATIN1"] {
            let Err(SetupError::DatabaseCheck { code, message }) = check_encoding(other, "omz")
            else {
                panic!("{other} was accepted");
            };
            assert_eq!(code, "database_not_utf8");
            assert!(
                message.contains(other) && message.contains("ENCODING 'UTF8'"),
                "{message}"
            );
        }
        assert_eq!(connections_warning(60), None);
        assert_eq!(
            connections_warning(59).as_deref(),
            Some("warning: max_connections is 59, the services need about 60")
        );
    }

    #[test]
    fn rejects_incomplete_strings() {
        assert!(matches!(
            Dsn::parse("nope"),
            Err(SetupError::DatabaseUrlSyntax(_))
        ));
        for (text, reason) in [
            ("mysql://u:p@h/db", "the scheme must be postgres://"),
            ("postgres:///db", "no host"),
            ("postgres://h/db", "no user"),
            ("postgres://u:p@h", "no database name"),
            ("postgres://u:p@h/a/b", "no database name"),
        ] {
            assert!(
                matches!(Dsn::parse(text), Err(SetupError::DatabaseUrl { reason: r }) if r == reason),
                "{text}"
            );
        }
    }

    async fn admin() -> Option<(PgPool, String)> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        Some((PgPool::connect(&base).await.unwrap(), base))
    }

    fn url_for(base: &str, user: Option<(&str, &str)>, database: &str) -> String {
        let mut url = PgConnectOptions::from_str(base).unwrap().to_url_lossy();
        url.set_path(database);
        if let Some((name, password)) = user {
            url.set_username(name).unwrap();
            url.set_password(Some(password)).unwrap();
        }
        url.to_string()
    }

    #[tokio::test]
    async fn prepare_creates_the_schemas_and_checks_the_role() {
        let Some((admin, base)) = admin().await else {
            return;
        };
        let id = Uuid::now_v7().simple().to_string();
        let database = format!("omz_setup_t_{id}");
        let role = format!("omz_setup_r_{id}");
        for statement in [
            format!("CREATE DATABASE {database}"),
            format!("CREATE ROLE {role} LOGIN PASSWORD 'pw'"),
        ] {
            sqlx::query(AssertSqlSafe(statement))
                .execute(&admin)
                .await
                .unwrap();
        }

        let owner = Dsn::parse(&url_for(&base, None, &database)).unwrap();
        let detail = prepare(&owner).await.unwrap();
        assert!(detail.starts_with("PostgreSQL "), "{detail}");
        assert!(detail.contains(&format!("database {database}")), "{detail}");
        assert!(!detail.contains("warning"), "{detail}");
        let schemas: Vec<String> = sqlx::query_scalar(
            "SELECT nspname::text FROM pg_namespace WHERE nspname IN ('omz','keycloak','vault','zulip') ORDER BY 1",
        )
        .fetch_all(&PgPool::connect(&owner.url).await.unwrap())
        .await
        .unwrap();
        assert_eq!(schemas, ["keycloak", "omz", "vault", "zulip"]);
        assert_eq!(prepare(&owner).await.unwrap(), detail);

        let guest = Dsn::parse(&url_for(&base, Some((&role, "pw")), &database)).unwrap();
        let refused = prepare(&guest).await;
        assert!(
            matches!(
                refused,
                Err(SetupError::DatabaseCheck {
                    code: "database_no_create",
                    ..
                })
            ),
            "{refused:?}"
        );

        for statement in [
            format!("DROP DATABASE {database} WITH (FORCE)"),
            format!("DROP ROLE {role}"),
        ] {
            sqlx::query(AssertSqlSafe(statement))
                .execute(&admin)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn a_database_that_is_not_utf8_is_refused() {
        let Some((admin, base)) = admin().await else {
            return;
        };
        let database = format!("omz_setup_a_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!(
            "CREATE DATABASE {database} ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0"
        )))
        .execute(&admin)
        .await
        .unwrap();
        let dsn = Dsn::parse(&url_for(&base, None, &database)).unwrap();
        let refused = prepare(&dsn).await;
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {database} WITH (FORCE)"
        )))
        .execute(&admin)
        .await
        .unwrap();
        assert!(
            matches!(
                &refused,
                Err(SetupError::DatabaseCheck { code: "database_not_utf8", message })
                    if message.contains("SQL_ASCII")
            ),
            "{refused:?}"
        );
    }

    #[tokio::test]
    async fn unreachable_servers_fail_fast() {
        let dsn = Dsn::parse("postgres://u:p@127.0.0.1:1/omz").unwrap();
        assert!(matches!(
            prepare(&dsn).await,
            Err(SetupError::DatabaseConnect(_))
        ));
    }
}
