//! The bytes behind attachments and covers.
//! A file row (`omz.docs_files`) names its content by SHA-256 and the store holding it.
//! The `pg` store keeps one `omz.docs_blobs` row per content.
//! The `fs` store keeps one file per content under `<data dir>/docs-blobs/<first byte>/<sha256>`.
//! Downloads go through the docs routes after an access check.

use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use axum::http::StatusCode;

use omz_core::{AppState, Error, Result};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use tokio::fs;
use uuid::Uuid;

use crate::caller::Caller;
use crate::config::{self, StoreKind};

/// A content address.
pub type Sha256Sum = [u8; 32];

/// The SHA-256 of `bytes`.
pub fn sha256(bytes: &[u8]) -> Sha256Sum {
    Sha256::digest(bytes).into()
}

/// A blob store and where it keeps bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobStore {
    Pg,
    Fs(PathBuf),
}

impl BlobStore {
    /// The store of `kind` on this server.
    pub fn of(state: &AppState, kind: StoreKind) -> Self {
        match kind {
            StoreKind::Pg => Self::Pg,
            StoreKind::Fs => Self::Fs(config::blob_dir(state.config())),
        }
    }

    pub fn kind(&self) -> StoreKind {
        match self {
            Self::Pg => StoreKind::Pg,
            Self::Fs(_) => StoreKind::Fs,
        }
    }

    /// Keeps `bytes` and returns their address; storing the same bytes again changes nothing. An `fs` write lands
    /// before the caller's transaction commits, so a rollback can leave an unreferenced file for the orphan sweep.
    pub async fn put(&self, conn: &mut PgConnection, bytes: &[u8]) -> Result<Sha256Sum> {
        let sum = sha256(bytes);
        match self {
            Self::Pg => {
                sqlx::query(
                    "INSERT INTO omz.docs_blobs (sha256, bytes, size_bytes) VALUES ($1, $2, $3) \
                     ON CONFLICT (sha256) DO NOTHING",
                )
                .bind(sum.as_slice())
                .bind(bytes)
                .bind(i64::try_from(bytes.len()).unwrap_or(i64::MAX))
                .execute(conn)
                .await?;
            }
            Self::Fs(dir) => write_once(&path_of(dir, &sum), bytes).await?,
        }
        Ok(sum)
    }

    /// The bytes at `sum`, or `None` when this store does not hold them.
    pub async fn get(&self, conn: &mut PgConnection, sum: &Sha256Sum) -> Result<Option<Vec<u8>>> {
        match self {
            Self::Pg => Ok(sqlx::query_scalar(
                "SELECT bytes FROM omz.docs_blobs WHERE sha256 = $1",
            )
            .bind(sum.as_slice())
            .fetch_optional(conn)
            .await?),
            Self::Fs(dir) => {
                let path = path_of(dir, sum);
                match fs::read(&path).await {
                    Ok(bytes) => Ok(Some(bytes)),
                    Err(source) if source.kind() == ErrorKind::NotFound => Ok(None),
                    Err(source) => Err(FileError { path, source }.into()),
                }
            }
        }
    }
}

/// A stored upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct File {
    pub id: Uuid,
    pub sha256: Sha256Sum,
    pub size_bytes: i64,
    pub content_type: String,
    pub store: StoreKind,
}

/// Keeps `bytes` in the configured store (`docs.blob_store`) and records a file row naming `caller`.
/// The row also names the key and the agent marker the caller came with.
pub async fn save(
    conn: &mut PgConnection,
    state: &AppState,
    caller: &Caller,
    content_type: &str,
    bytes: &[u8],
) -> Result<File> {
    let store = BlobStore::of(state, config::blob_store(&mut *conn).await?);
    let sum = store.put(&mut *conn, bytes).await?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store, person_id, api_key_id, via_agent) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(sum.as_slice())
    .bind(i64::try_from(bytes.len()).unwrap_or(i64::MAX))
    .bind(content_type)
    .bind(store.kind().name())
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .fetch_one(&mut *conn)
    .await?;
    Ok(File {
        id,
        sha256: sum,
        size_bytes: i64::try_from(bytes.len()).unwrap_or(i64::MAX),
        content_type: content_type.to_owned(),
        store: store.kind(),
    })
}

/// The file row `id` and its bytes from the store it records; `None` for an unknown id. Check access first.
pub async fn load(
    conn: &mut PgConnection,
    state: &AppState,
    id: Uuid,
) -> Result<Option<(File, Vec<u8>)>> {
    let row: Option<(Vec<u8>, i64, String, String)> = sqlx::query_as(
        "SELECT sha256, size_bytes, content_type, store FROM omz.docs_files WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((sum, size_bytes, content_type, store)) = row else {
        return Ok(None);
    };
    let (Ok(sum), Some(kind)) = (
        Sha256Sum::try_from(sum.as_slice()),
        StoreKind::parse(&store),
    ) else {
        return Err(missing(id));
    };
    let bytes = BlobStore::of(state, kind)
        .get(conn, &sum)
        .await?
        .ok_or_else(|| missing(id))?;
    let file = File {
        id,
        sha256: sum,
        size_bytes,
        content_type,
        store: kind,
    };
    Ok(Some((file, bytes)))
}

fn path_of(dir: &Path, sum: &Sha256Sum) -> PathBuf {
    let [first, ..] = *sum;
    dir.join(format!("{first:02x}")).join(hex::encode(sum))
}

// Written to a temporary name and renamed, so a reader never sees half a file.
async fn write_once(path: &Path, bytes: &[u8]) -> Result<()> {
    let at = |path: &Path| {
        let path = path.to_owned();
        move |source| FileError { path, source }
    };
    if fs::try_exists(path).await.map_err(at(path))? {
        return Ok(());
    }
    let dir = path.parent().unwrap_or(path);
    fs::create_dir_all(dir).await.map_err(at(dir))?;
    let partial = path.with_extension(format!("partial-{}", Uuid::now_v7()));
    fs::write(&partial, bytes).await.map_err(at(&partial))?;
    fs::rename(&partial, path).await.map_err(at(path))?;
    Ok(())
}

/// The `fs` blob store cannot read or write one of its files.
#[derive(Debug, thiserror::Error)]
#[error("cannot read or write {}", path.display())]
pub struct FileError {
    path: PathBuf,
    #[source]
    source: io::Error,
}

impl From<FileError> for Error {
    fn from(error: FileError) -> Self {
        tracing::error!(error = %error, source = %error.source, "docs: blob store file access failed");
        Self::Domain {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "docs_blob_store_failed",
            message: format!("{error}: {}", error.source),
            hint: "Check that the server can write its data directory (docs-blobs), then retry.",
        }
    }
}

fn missing(id: Uuid) -> Error {
    tracing::error!(%id, "docs: a file row names bytes its store does not hold");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "docs_blob_missing",
        message: "the bytes of this file are missing from its store".to_owned(),
        hint: "Restore the docs file store (the database, or docs-blobs with the fs store) from backup.",
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{path_of, sha256};

    #[test]
    fn content_addresses_are_sha256_split_by_their_first_byte() {
        let sum = sha256(b"abc");
        assert_eq!(
            hex::encode(sum),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            path_of(Path::new("/d"), &sum),
            Path::new("/d/ba/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
    }
}
