//! Plugins the server registers itself for modules it hosts, such as a service module's UI.

use omz_core::{AppState, ModuleState, Result};
use sha2::{Digest, Sha256};
use sqlx::types::Json as Stored;

use super::model::Manifest;
use crate::audience::Audience;

/// A plugin whose remote entry a hosted module serves.
#[derive(Debug, Clone, PartialEq)]
pub struct HostedPlugin {
    /// A plugin id such as `service.hello`.
    pub id: String,
    pub name: String,
    pub description: String,
    /// Where clients load the remote entry, such as `/modules/hello/ui/remoteEntry.js?v=1.0.0`.
    pub entry: String,
    pub version: String,
    pub manifest: Manifest,
    pub audience: Audience,
}

/// Registers `plugin` with `entry` as its current version, replacing a version of the same name, and turns it on.
pub async fn register_hosted(state: &AppState, plugin: &HostedPlugin) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query(
        "INSERT INTO omz.platform_plugins (id, name, description, enabled, audience) VALUES ($1, $2, $3, true, $4) \
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, \
         audience = EXCLUDED.audience, enabled = true, updated_at = now()",
    )
    .bind(&plugin.id)
    .bind(&plugin.name)
    .bind(&plugin.description)
    .bind(Stored(&plugin.audience))
    .execute(&mut *tx)
    .await?;
    let mut hash = Sha256::new();
    hash.update(plugin.entry.as_bytes());
    hash.update(serde_json::to_vec(&plugin.manifest)?);
    sqlx::query(
        "INSERT INTO omz.platform_plugin_versions (plugin_id, version, source, url, digest, manifest) \
         VALUES ($1, $2, 'url', $3, $4, $5) ON CONFLICT (plugin_id, version) DO UPDATE SET \
         url = EXCLUDED.url, digest = EXCLUDED.digest, manifest = EXCLUDED.manifest",
    )
    .bind(&plugin.id)
    .bind(&plugin.version)
    .bind(&plugin.entry)
    .bind(hex::encode(hash.finalize()))
    .bind(Stored(&plugin.manifest))
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE omz.platform_plugins SET current_version = $2 WHERE id = $1")
        .bind(&plugin.id)
        .bind(&plugin.version)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Turns a registered plugin on or off; nothing happens when there is none.
pub async fn set_hosted_state(state: &AppState, id: &str, wanted: ModuleState) -> Result<()> {
    sqlx::query("UPDATE omz.platform_plugins SET enabled = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(wanted.is_enabled())
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

/// Deletes a plugin and its versions; nothing happens when there is none.
pub async fn remove_hosted(state: &AppState, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM omz.platform_plugins WHERE id = $1")
        .bind(id)
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}
