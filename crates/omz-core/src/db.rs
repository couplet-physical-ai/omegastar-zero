use std::str::FromStr;
use std::time::Duration;

use sqlx::PgPool;
use sqlx::migrate::{Migration, Migrator};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

use crate::Result;

/// The schema that holds every Omegastar Zero table and the shared migrations table.
pub const SCHEMA: &str = "omz";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONNECTIONS: u32 = 16;

/// The pool of connections to the one Postgres database. Every connection runs with `search_path = omz`.
#[derive(Debug, Clone)]
pub struct Db {
    pool: PgPool,
}

impl Db {
    /// Connects to `url`, failing when no connection is made within 10 seconds.
    pub async fn connect(url: &str) -> Result<Self> {
        let options = PgConnectOptions::from_str(url)?.options([("search_path", SCHEMA)]);
        let pool = PgPoolOptions::new()
            .max_connections(MAX_CONNECTIONS)
            .acquire_timeout(CONNECT_TIMEOUT)
            .connect_with(options)
            .await?;
        Ok(Self { pool })
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }
}

/// Applies every pending migration of `migrators` as one set, ordered by version.
/// One table, `omz._sqlx_migrations`, tracks them all.
/// Applied versions that no migrator lists, such as those of a removed module, do not fail the run.
pub async fn run_migrations(db: &Db, migrators: &[&Migrator]) -> Result<()> {
    let migrations: Vec<Migration> = migrators
        .iter()
        .flat_map(|migrator| migrator.iter().cloned())
        .collect();
    let mut migrator = Migrator::with_migrations(migrations);
    migrator.set_ignore_missing(true);
    migrator.dangerous_set_table_name(format!("{SCHEMA}._sqlx_migrations"));
    migrator.create_schema(SCHEMA);
    migrator.run(&db.pool).await?;
    Ok(())
}
