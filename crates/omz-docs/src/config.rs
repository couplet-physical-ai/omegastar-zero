//! Docs settings, kept in the server's settings table.

use std::path::PathBuf;

use axum::http::StatusCode;
use omz_core::{Config, Error, Result, settings};
use serde::{Deserialize, Serialize};
use sqlx::PgExecutor;
use utoipa::ToSchema;

/// Where new uploads keep their bytes: the platform setting `docs.blob_store`, `"pg"` (the default) or `"fs"`,
/// stored under this key.
pub const BLOB_STORE: &str = "platform.docs.blob_store";

/// A blob store. Each file records the one holding it, so changing [`BLOB_STORE`] keeps older files readable.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
#[schema(as = DocsBlobStore)]
pub enum StoreKind {
    /// In the database (`omz.docs_blobs`): backed up with it, nothing to configure.
    #[default]
    Pg,
    /// Files under [`blob_dir`], for big installs; add the directory to the backup set.
    Fs,
}

impl StoreKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Pg => "pg",
            Self::Fs => "fs",
        }
    }

    /// The store a `docs_files.store` value names.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Pg, Self::Fs]
            .into_iter()
            .find(|kind| kind.name() == name)
    }
}

/// The store new uploads go to, from [`BLOB_STORE`].
pub async fn blob_store(conn: impl PgExecutor<'_>) -> Result<StoreKind> {
    let Some(name) = settings::get::<String>(conn, BLOB_STORE).await? else {
        return Ok(StoreKind::default());
    };
    StoreKind::parse(&name).ok_or_else(|| Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "docs_blob_store_unknown",
        message: format!("the docs.blob_store setting names no blob store: {name}"),
        hint: "Set the docs.blob_store platform setting to \"pg\" or \"fs\" (PUT /api/v1/platform/settings/docs.blob_store).",
    })
}

/// The directory of the `fs` blob store: `docs-blobs` in the server's data directory.
pub fn blob_dir(config: &Config) -> PathBuf {
    config.data_dir.join("docs-blobs")
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use omz_core::Config;

    use super::{StoreKind, blob_dir};

    #[test]
    fn store_names_round_trip_and_nothing_else_parses() {
        for kind in [StoreKind::Pg, StoreKind::Fs] {
            assert_eq!(StoreKind::parse(kind.name()), Some(kind));
            assert_eq!(serde_json::to_value(kind).unwrap(), kind.name());
        }
        for other in ["", "PG", "s3", "fs "] {
            assert_eq!(StoreKind::parse(other), None, "{other:?}");
        }
        assert_eq!(StoreKind::default(), StoreKind::Pg);
    }

    #[test]
    fn the_fs_store_lives_in_the_data_directory() {
        let config = Config {
            data_dir: PathBuf::from("/srv/omz"),
            ..Config::default()
        };
        assert_eq!(blob_dir(&config), PathBuf::from("/srv/omz/docs-blobs"));
    }
}
