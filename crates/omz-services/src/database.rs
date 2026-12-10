//! A service's place in the server's database.
//! It gets a schema of its own, owned by a login role of its own when the server's user may create roles.
//! Its connection string reaches it as `DATABASE_URL`.

use omz_core::{AppState, Error, Result};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use url::Url;

use crate::manifest::is_module_id;

/// How the service reaches its schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Access {
    /// A login role that owns the schema and nothing else.
    Own { role: String },
    /// The server's own credentials with the schema first on the search path, when roles cannot be made.
    Shared,
}

/// `omz_svc_<id>_<6 hex of the database name>`.
/// Role names are global to a Postgres server, so the database name keeps two installs on one Postgres apart.
pub(crate) fn role_name(id: &str, database: &str) -> String {
    let tag: String = hex::encode(digest(&SHA256, database.as_bytes()))
        .chars()
        .take(6)
        .collect();
    format!("omz_svc_{id}_{tag}")
}

fn checked(id: &str) -> Result<&str> {
    if is_module_id(id) {
        Ok(id)
    } else {
        Err(Error::BadRequest {
            code: "invalid_module_id",
            message: format!("{id} is not a module id"),
        })
    }
}

async fn run(pool: &PgPool, sql: String) -> Result<(), sqlx::Error> {
    sqlx::query(AssertSqlSafe(sql))
        .execute(pool)
        .await
        .map(drop)
}

async fn database_name(pool: &PgPool) -> Result<String> {
    Ok(sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await?)
}

/// Creates the schema `<id>` and, when allowed, its owner role with `password`. Runs again safely.
pub(crate) async fn provision(state: &AppState, id: &str, password: &str) -> Result<Access> {
    let id = checked(id)?;
    let pool = state.db()?.pool();
    let role = role_name(id, &database_name(pool).await?);
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
            .bind(&role)
            .fetch_one(pool)
            .await?;
    let may_create: bool = sqlx::query_scalar(
        "SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_one(pool)
    .await?;
    if !may_create {
        run(pool, format!("CREATE SCHEMA IF NOT EXISTS {id}")).await?;
        return Ok(Access::Shared);
    }
    let verb = if exists { "ALTER" } else { "CREATE" };
    let password = password.replace('\'', "''");
    run(
        pool,
        format!("{verb} ROLE {role} LOGIN PASSWORD '{password}'"),
    )
    .await?;
    run(pool, format!("GRANT {role} TO CURRENT_USER")).await?;
    run(
        pool,
        format!("CREATE SCHEMA IF NOT EXISTS {id} AUTHORIZATION {role}"),
    )
    .await?;
    run(pool, format!("ALTER SCHEMA {id} OWNER TO {role}")).await?;
    run(pool, format!("ALTER ROLE {role} SET search_path = {id}")).await?;
    run(
        pool,
        format!(
            "DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO {role}', current_database()); END $$"
        ),
    )
    .await?;
    Ok(Access::Own { role })
}

/// Drops the schema with everything in it, and the role when the service had its own.
pub(crate) async fn purge(state: &AppState, id: &str, access: &Access) -> Result<()> {
    let id = checked(id)?;
    let pool = state.db()?.pool();
    run(pool, format!("DROP SCHEMA IF EXISTS {id} CASCADE")).await?;
    if let Access::Own { role } = access {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(pool)
                .await?;
        if exists {
            run(pool, format!("DROP OWNED BY {role}")).await?;
            run(pool, format!("DROP ROLE {role}")).await?;
        }
    }
    Ok(())
}

/// The `DATABASE_URL` of the service: the server's database, as the service's role, or as the server
/// with `search_path` set to the schema. `None` when `server` has no host.
/// Of the server's parameters only `sslmode` stays, since drivers send others to PostgreSQL as settings.
pub(crate) fn service_url(server: &Url, id: &str, access: &Access, password: &str) -> Option<Url> {
    let mut url = server.clone();
    let kept: Vec<(String, String)> = server
        .query_pairs()
        .filter(|(key, value)| key == "sslmode" && !matches!(value.as_ref(), "prefer" | "allow"))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    if let Access::Own { role } = access {
        url.set_username(role).ok()?;
        url.set_password(Some(password)).ok()?;
    }
    let shared =
        (*access == Access::Shared).then(|| ("options".to_owned(), format!("-c search_path={id}")));
    if !kept.is_empty() || shared.is_some() {
        url.query_pairs_mut()
            .extend_pairs(kept.iter().chain(shared.iter()));
    }
    Some(url)
}

/// The server's own connection string, from its pool.
pub(crate) fn server_url(state: &AppState) -> Result<Url> {
    Ok(state.db()?.pool().connect_options().to_url_lossy())
}

#[cfg(test)]
mod tests {
    use url::Url;

    use super::{Access, role_name, service_url};

    #[test]
    fn role_names_tell_databases_apart() {
        let one = role_name("hello", "omz");
        assert!(one.starts_with("omz_svc_hello_"), "{one}");
        assert_eq!(one.len(), "omz_svc_hello_".len() + 6);
        assert_eq!(one, role_name("hello", "omz"));
        assert_ne!(one, role_name("hello", "omz_demo"));
    }

    #[test]
    fn own_access_swaps_the_credentials_and_keeps_tls() {
        let server = Url::parse(
            "postgres://omz:pw@db.example.com:5432/omz?statement-cache-capacity=100&sslmode=require&application_name=omz&options=-c%20search_path%3Domz",
        )
        .unwrap();
        let own = Access::Own {
            role: "omz_svc_hello_abc123".into(),
        };
        let url = service_url(&server, "hello", &own, "s3cret").unwrap();
        assert_eq!(
            url.as_str(),
            "postgres://omz_svc_hello_abc123:s3cret@db.example.com:5432/omz?sslmode=require"
        );
    }

    #[test]
    fn shared_access_sets_the_search_path() {
        let server = Url::parse(
            "postgres://omz:pw@db.example.com:5432/omz?sslmode=prefer&statement-cache-capacity=100",
        )
        .unwrap();
        let url = service_url(&server, "hello", &Access::Shared, "unused").unwrap();
        assert_eq!(url.username(), "omz");
        assert_eq!(url.password(), Some("pw"));
        let pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(
            pairs,
            [("options".to_owned(), "-c search_path=hello".to_owned())]
        );
        let allowed = Url::parse("postgres://omz:pw@db.example.com/omz?sslmode=allow").unwrap();
        let own = Access::Own { role: "r".into() };
        assert_eq!(
            service_url(&allowed, "hello", &own, "p").unwrap().query(),
            None
        );
        let bare = Url::parse("postgres://omz:pw@db.example.com/omz").unwrap();
        let own = Access::Own { role: "r".into() };
        assert_eq!(
            service_url(&bare, "hello", &own, "p").unwrap().query(),
            None
        );
        let socket = Url::parse("postgres:omz").unwrap();
        assert_eq!(service_url(&socket, "hello", &own, "p"), None);
    }
}
