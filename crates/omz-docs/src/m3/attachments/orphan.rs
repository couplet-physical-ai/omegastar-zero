//! The orphan sweep: file rows nothing names any more (their pages were purged), then bytes no file row names, in
//! both blob stores. Uploads hold a shared lock the sweep takes exclusively, so bytes an upload is about to name are
//! never deleted under it.

use std::path::Path;
use std::time::Duration;

use omz_core::{AppState, Result};
use sqlx::PgConnection;
use tokio::time::sleep;
use tokio::{fs, select};

use crate::blobs::Sha256Sum;
use crate::config;
use crate::db::{self, Tx};
use crate::hub::{Stopping, hub};

/// Advisory-lock key of the sweep: uploads hold it shared, the sweep exclusively.
const SWEEP_LOCK: i64 = 0x0D0C_5EE9;
/// Rows and files younger than this are left alone.
pub const GRACE: Duration = Duration::from_hours(1);
/// How often the server sweeps.
pub const EVERY: Duration = Duration::from_hours(6);

/// What one sweep deleted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Swept {
    pub files: u64,
    pub blobs: u64,
    pub disk_files: u64,
}

/// Held by an upload until it commits, so the sweep never deletes bytes the upload names.
pub async fn hold_shared(tx: &mut Tx) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared($1)")
        .bind(SWEEP_LOCK)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Deletes file rows older than `grace` that no attachment, cover or version names, then `pg` blobs and `fs` files
/// no file row names.
pub async fn sweep(state: &AppState, grace: Duration) -> Result<Swept> {
    let seconds = f64::from(u32::try_from(grace.as_secs()).unwrap_or(u32::MAX));
    let mut tx = db::begin(state).await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(SWEEP_LOCK)
        .execute(&mut *tx)
        .await?;
    let files = sqlx::query(
        "DELETE FROM omz.docs_files f WHERE f.created_at < now() - make_interval(secs => $1) \
           AND NOT EXISTS (SELECT 1 FROM omz.docs_page_attachments a WHERE a.blob_id = f.id) \
           AND NOT EXISTS (SELECT 1 FROM omz.docs_pages p WHERE p.cover_blob_id = f.id)",
    )
    .bind(seconds)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    let blobs = sqlx::query(
        "DELETE FROM omz.docs_blobs b WHERE b.created_at < now() - make_interval(secs => $1) \
           AND NOT EXISTS (SELECT 1 FROM omz.docs_files f WHERE f.sha256 = b.sha256 AND f.store = 'pg')",
    )
    .bind(seconds)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    let disk_files = sweep_dir(&mut tx, &config::blob_dir(state.config()), grace).await?;
    tx.commit().await?;
    Ok(Swept {
        files,
        blobs,
        disk_files,
    })
}

// Files of the `fs` store (`<dir>/<first byte>/<sha256>`) older than `grace` that no `fs` file row names.
async fn sweep_dir(conn: &mut PgConnection, dir: &Path, grace: Duration) -> Result<u64> {
    let Ok(mut shards) = fs::read_dir(dir).await else {
        return Ok(0);
    };
    let mut deleted = 0;
    while let Ok(Some(shard)) = shards.next_entry().await {
        let Ok(mut entries) = fs::read_dir(shard.path()).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            let old = entry
                .metadata()
                .await
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age >= grace);
            let named = match content_name(&path) {
                Some(sum) => named_on_disk(&mut *conn, &sum).await?,
                None => true,
            };
            if old && !named && fs::remove_file(&path).await.is_ok() {
                deleted += 1;
            }
        }
    }
    Ok(deleted)
}

fn content_name(path: &Path) -> Option<Sha256Sum> {
    let name = path.file_name()?.to_str()?;
    let bytes = hex::decode(name).ok()?;
    Sha256Sum::try_from(bytes.as_slice()).ok()
}

async fn named_on_disk(conn: &mut PgConnection, sum: &Sha256Sum) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_files WHERE sha256 = $1 AND store = 'fs')",
    )
    .bind(sum.as_slice())
    .fetch_one(conn)
    .await?)
}

/// Sweeps every [`EVERY`] until the server stops.
pub fn run(state: &AppState) {
    let state = state.clone();
    hub(&state).spawn(|mut stopping: Stopping| async move {
        loop {
            select! {
                () = stopping.wait() => return,
                () = sleep(EVERY) => {}
            }
            match sweep(&state, GRACE).await {
                Ok(swept) => tracing::info!(?swept, "docs: orphan sweep"),
                Err(error) => tracing::warn!(%error, "docs: orphan sweep failed"),
            }
        }
    });
}
