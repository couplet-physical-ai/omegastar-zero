//! The migration oracle: sqlx 0.9.1's own migrator, run exactly as `omz_core::run_migrations` runs it (every crate's
//! migrations as one set, `ignore_missing`, the table `omz._sqlx_migrations`, the schema `omz`, a pool
//! with `search_path = omz`). `gate.ts` drives it against `TempDb` databases to prove the TypeScript runner reads
//! and writes the tracking table exactly as the Rust server did.
//!
//! Build it offline next to a copy of the repository's `Cargo.lock`, with this manifest:
//!
//! ```toml
//! [package]
//! name = "omz-migrate-oracle"
//! version = "0.1.0"
//! edition = "2021"
//!
//! [workspace]
//!
//! [dependencies]
//! sqlx = { version = "=0.9.1", default-features = false, features = ["runtime-tokio", "tls-rustls", "postgres", "migrate"] }
//! tokio = { version = "=1.54.1", features = ["rt", "macros"] }
//! ```
//!
//! `cargo build --offline`, then:
//!
//! - `omz-migrate-oracle list <dir>…`: every migration as sqlx resolves the directories, one tab-separated line each
//!   (version, description, SHA-384 hex, no_tx).
//! - `omz-migrate-oracle apply <skip> <dir>…`: runs the migrator over every migration whose version is not
//!   in the comma-separated `<skip>` list (`-` for none).
//! - `omz-migrate-oracle check <dir>…`: what sqlx sees in the table before it runs (applied rows, pending versions,
//!   changed checksums), then runs the migrator and prints `run=ok` or `run=error <message>`.
//!
//! The database URL comes from the environment variable `ORACLE_DATABASE_URL` and is never printed.

use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use sqlx::PgPool;
use sqlx::migrate::{Migrate, Migration, Migrator};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

const TABLE: &str = "omz._sqlx_migrations";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn resolve(dirs: &[String]) -> Vec<Migration> {
    let mut all = Vec::new();
    for dir in dirs {
        let migrator = Migrator::new(Path::new(dir)).await.unwrap_or_else(|e| fail(&format!("resolve {dir}: {e}")));
        all.extend(migrator.iter().cloned());
    }
    all
}

/// `omz_core::run_migrations`, line for line.
fn migrator(migrations: Vec<Migration>) -> Migrator {
    let mut migrator = Migrator::with_migrations(migrations);
    migrator.set_ignore_missing(true);
    migrator.dangerous_set_table_name(TABLE);
    migrator.create_schema("omz");
    migrator
}

/// `omz_core::Db::connect`.
async fn pool() -> PgPool {
    let url = std::env::var("ORACLE_DATABASE_URL").unwrap_or_else(|_| fail("ORACLE_DATABASE_URL is not set"));
    let options = PgConnectOptions::from_str(&url)
        .unwrap_or_else(|_| fail("ORACLE_DATABASE_URL does not parse"))
        .options([("search_path", "omz")]);
    PgPoolOptions::new()
        .max_connections(16)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await
        .unwrap_or_else(|e| fail(&format!("connect: {e}")))
}

fn fail(message: &str) -> ! {
    eprintln!("oracle: {message}");
    std::process::exit(2)
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("list") => {
            for m in migrator(resolve(&args[1..]).await).iter() {
                println!("{}\t{}\t{}\t{}", m.version, m.description, hex(&m.checksum), m.no_tx);
            }
        }
        Some("apply") if args.len() >= 2 => {
            let skip: Vec<i64> = if args[1] == "-" {
                Vec::new()
            } else {
                args[1].split(',').map(|v| v.parse().unwrap_or_else(|_| fail("bad skip list"))).collect()
            };
            let migrations = resolve(&args[2..]).await.into_iter().filter(|m| !skip.contains(&m.version)).collect();
            let pool = pool().await;
            match migrator(migrations).run(&pool).await {
                Ok(()) => println!("run=ok"),
                Err(e) => println!("run=error {e}"),
            }
            pool.close().await;
        }
        Some("check") => {
            let migrator = migrator(resolve(&args[1..]).await);
            let pool = pool().await;
            {
                let mut conn = pool.acquire().await.unwrap_or_else(|e| fail(&format!("acquire: {e}")));
                let applied = conn.list_applied_migrations(TABLE).await.unwrap_or_else(|e| fail(&format!("list: {e}")));
                let applied: HashMap<i64, Vec<u8>> =
                    applied.into_iter().map(|a| (a.version, a.checksum.into_owned())).collect();
                let mut pending = Vec::new();
                let mut changed = Vec::new();
                for m in migrator.iter() {
                    match applied.get(&m.version) {
                        None => pending.push(m.version),
                        Some(sum) if sum.as_slice() != &*m.checksum => changed.push(m.version),
                        Some(_) => {}
                    }
                }
                println!("applied={} pending={pending:?} changed={changed:?}", applied.len());
            }
            match migrator.run(&pool).await {
                Ok(()) => println!("run=ok"),
                Err(e) => println!("run=error {e}"),
            }
            pool.close().await;
        }
        _ => fail("usage: omz-migrate-oracle list <dir>… | apply <skip|-> <dir>… | check <dir>…"),
    }
}
