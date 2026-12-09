//! Plugins: Module Federation remotes registered by URL, or built bundles stored in the database and served
//! at `/plugins/<id>/<path>`, each turned on for an audience.

pub(crate) mod archive;
pub(crate) mod http;
pub(crate) mod model;

use omz_core::{Actor, Result};
use serde_json::Map;
use sqlx::PgConnection;
use sqlx::types::Json;

use crate::audience::Audience;
use model::{Manifest, PluginInput, PluginRemote, PluginStatus};

/// `^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$`, for example `acme.board`.
pub(crate) fn is_plugin_id(id: &str) -> bool {
    let mut parts = id.split('.');
    let head = parts.next().unwrap_or_default();
    let tail: Vec<&str> = parts.collect();
    let head_ok = !head.is_empty()
        && head
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let tail_ok = tail.iter().all(|part| {
        let mut chars = part.chars();
        chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            && part.len() <= 41
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    });
    head_ok && (1..=3).contains(&tail.len()) && tail_ok
}

/// The Module Federation container name a plugin gets when its manifest names none.
pub(crate) fn default_remote_name(id: &str) -> String {
    id.replace(['.', '-'], "_")
}

/// Where a client loads a version's remote entry from.
pub(crate) fn entry_url(id: &str, digest: &str, url: Option<&str>, manifest: &Manifest) -> String {
    if let Some(url) = url {
        return url.to_owned();
    }
    let entry = manifest
        .remote
        .as_ref()
        .and_then(|r| r.entry.as_deref())
        .unwrap_or("remoteEntry.js");
    let short: String = digest.chars().take(12).collect();
    format!("/plugins/{id}/{entry}?v={short}")
}

/// The enabled plugins with a current version whose audience reaches `actor`, as layout inputs.
pub(crate) async fn inputs_for(conn: &mut PgConnection, actor: &Actor) -> Result<Vec<PluginInput>> {
    type Row = (
        String,
        Json<Audience>,
        String,
        String,
        Option<String>,
        Json<Manifest>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT p.id, p.audience, v.version, v.digest, v.url, v.manifest FROM omz.platform_plugins p \
         JOIN omz.platform_plugin_versions v ON v.plugin_id = p.id AND v.version = p.current_version \
         WHERE p.enabled ORDER BY p.id",
    )
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter(|(_, Json(audience), ..)| audience.reaches(actor))
        .map(
            |(id, _, version, digest, url, Json(manifest))| PluginInput {
                remote: PluginRemote {
                    name: manifest
                        .remote
                        .as_ref()
                        .and_then(|r| r.name.clone())
                        .unwrap_or_else(|| default_remote_name(&id)),
                    entry: entry_url(&id, &digest, url.as_deref(), &manifest),
                },
                exposes: manifest.exposes,
                contributes: manifest.contributes,
                settings: Map::new(),
                status: PluginStatus::Installed,
                id,
                version,
                digest,
            },
        )
        .collect())
}
