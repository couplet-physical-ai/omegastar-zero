//! The module's tables: enrolled hosts, enrollment codes and open alerts. Settings live in `omz.settings`.

use chrono::{DateTime, Utc};
use omz_core::{Result, settings};
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use sqlx::{PgConnection, PgExecutor, PgPool};
use uuid::Uuid;

use crate::model::{Alert, AlertKind, Settings, Severity};

const SETTINGS: &str = "proxmox.settings";
const HOST_COLUMNS: &str = "id, name, url, cluster, token_id, token_secret, fingerprint, endpoints, \
     nodes, added_by, added_at, updated_at, last_seen, last_error";

/// Another node of a cluster the daemon may ask when the enrolled one does not answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Endpoint {
    pub(crate) node: String,
    pub(crate) url: String,
    pub(crate) fingerprint: Option<String>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub(crate) struct HostRow {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) url: String,
    pub(crate) cluster: Option<String>,
    pub(crate) token_id: String,
    pub(crate) token_secret: Vec<u8>,
    pub(crate) fingerprint: Option<String>,
    pub(crate) endpoints: Json<Vec<Endpoint>>,
    pub(crate) nodes: Vec<String>,
    pub(crate) added_by: Option<Uuid>,
    pub(crate) added_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
    pub(crate) last_seen: Option<DateTime<Utc>>,
    pub(crate) last_error: Option<String>,
}

/// A host to enroll, or to enroll again with a new token.
#[derive(Debug, Clone)]
pub(crate) struct NewHost {
    pub(crate) name: String,
    pub(crate) url: String,
    pub(crate) cluster: Option<String>,
    pub(crate) token_id: String,
    pub(crate) token_secret: Vec<u8>,
    pub(crate) fingerprint: Option<String>,
    pub(crate) endpoints: Vec<Endpoint>,
    pub(crate) nodes: Vec<String>,
    pub(crate) added_by: Option<Uuid>,
}

pub(crate) async fn hosts(pool: &PgPool) -> Result<Vec<HostRow>> {
    let sql = format!("SELECT {HOST_COLUMNS} FROM omz.proxmox_hosts ORDER BY name");
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .fetch_all(pool)
        .await?)
}

pub(crate) async fn host(pool: &PgPool, id: Uuid) -> Result<Option<HostRow>> {
    let sql = format!("SELECT {HOST_COLUMNS} FROM omz.proxmox_hosts WHERE id = $1");
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(pool)
        .await?)
}

/// A name that fits the table's check: the prefix of every id under the host.
pub(crate) fn clean_name(text: &str) -> String {
    let kept: String = text
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .take(56)
        .collect();
    let trimmed = kept.trim_start_matches(['.', '_', '-']);
    if trimmed.is_empty() {
        "pve".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Saves `new`.
/// An earlier enrollment of the same cluster, or of the same URL for a standalone host, takes the new token
/// and addresses. Otherwise the host is added under its name, with `-2`, `-3`… when that is taken.
pub(crate) async fn save_host(conn: &mut PgConnection, new: &NewHost) -> Result<HostRow> {
    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM omz.proxmox_hosts \
         WHERE ($1::text IS NOT NULL AND cluster = $1) OR ($1::text IS NULL AND cluster IS NULL AND url = $2)",
    )
    .bind(&new.cluster)
    .bind(&new.url)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(id) = existing {
        let sql = format!(
            "UPDATE omz.proxmox_hosts SET url = $2, token_id = $3, token_secret = $4, fingerprint = $5, \
             endpoints = $6, nodes = $7, updated_at = now(), last_error = NULL WHERE id = $1 RETURNING {HOST_COLUMNS}"
        );
        return Ok(sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .bind(&new.url)
            .bind(&new.token_id)
            .bind(&new.token_secret)
            .bind(&new.fingerprint)
            .bind(Json(&new.endpoints))
            .bind(&new.nodes)
            .fetch_one(&mut *conn)
            .await?);
    }
    let base = clean_name(&new.name);
    let sql = format!(
        "INSERT INTO omz.proxmox_hosts (id, name, url, cluster, token_id, token_secret, fingerprint, endpoints, \
         nodes, added_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
         ON CONFLICT (name) DO NOTHING RETURNING {HOST_COLUMNS}"
    );
    for n in 1..=100_u32 {
        let name = if n == 1 {
            base.clone()
        } else {
            format!("{base}-{n}")
        };
        let saved: Option<HostRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql.clone()))
            .bind(Uuid::now_v7())
            .bind(&name)
            .bind(&new.url)
            .bind(&new.cluster)
            .bind(&new.token_id)
            .bind(&new.token_secret)
            .bind(&new.fingerprint)
            .bind(Json(&new.endpoints))
            .bind(&new.nodes)
            .bind(new.added_by)
            .fetch_optional(&mut *conn)
            .await?;
        if let Some(row) = saved {
            return Ok(row);
        }
    }
    Err(omz_core::Error::Conflict {
        code: "proxmox_name_taken",
        message: format!("every name from {base} to {base}-100 is taken"),
    })
}

pub(crate) async fn delete_host(pool: &PgPool, id: Uuid) -> Result<bool> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM omz.proxmox_alerts WHERE host_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let gone = sqlx::query("DELETE FROM omz.proxmox_hosts WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        > 0;
    tx.commit().await?;
    Ok(gone)
}

/// Records how the last poll of host `id` went.
pub(crate) async fn touch(
    pool: &PgPool,
    id: Uuid,
    seen: Option<DateTime<Utc>>,
    error: Option<&str>,
    nodes: &[String],
) -> Result<()> {
    sqlx::query(
        "UPDATE omz.proxmox_hosts SET last_seen = COALESCE($2, last_seen), last_error = $3, \
         nodes = CASE WHEN cardinality($4::text[]) > 0 THEN $4 ELSE nodes END WHERE id = $1",
    )
    .bind(id)
    .bind(seen)
    .bind(error)
    .bind(nodes)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn insert_code(
    pool: &PgPool,
    hash: &[u8],
    by: Option<Uuid>,
    expires_at: DateTime<Utc>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.proxmox_enroll_codes (code_hash, created_by, expires_at) VALUES ($1, $2, $3)",
    )
    .bind(hash)
    .bind(by)
    .bind(expires_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// Who made the code, while it is unused and unexpired; `None` otherwise.
pub(crate) async fn live_code(pool: &PgPool, hash: &[u8]) -> Result<Option<Option<Uuid>>> {
    Ok(sqlx::query_scalar(
        "SELECT created_by FROM omz.proxmox_enroll_codes \
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()",
    )
    .bind(hash)
    .fetch_optional(pool)
    .await?)
}

/// Uses the code up for `host`; false when it was used or expired meanwhile.
pub(crate) async fn use_code(conn: &mut PgConnection, hash: &[u8], host: Uuid) -> Result<bool> {
    let done = sqlx::query(
        "UPDATE omz.proxmox_enroll_codes SET used_at = now(), host_id = $2 \
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()",
    )
    .bind(hash)
    .bind(host)
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct AlertRow {
    id: String,
    host_id: Uuid,
    kind: String,
    severity: String,
    target: String,
    message: String,
    since: DateTime<Utc>,
}

/// The alerts open when the server last ran, with their host.
pub(crate) async fn open_alerts(pool: &PgPool) -> Result<Vec<(Uuid, Alert)>> {
    let rows: Vec<AlertRow> = sqlx::query_as(
        "SELECT id, host_id, kind, severity, target, message, since FROM omz.proxmox_alerts ORDER BY since",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let kind = AlertKind::parse(&row.kind)?;
            let severity = if row.severity == "critical" {
                Severity::Critical
            } else {
                Severity::Warning
            };
            Some((
                row.host_id,
                Alert {
                    id: row.id,
                    severity,
                    kind,
                    target: row.target,
                    message: row.message,
                    since: row.since,
                },
            ))
        })
        .collect())
}

pub(crate) async fn save_alert(pool: &PgPool, host: Uuid, alert: &Alert) -> Result<()> {
    let severity = match alert.severity {
        Severity::Warning => "warning",
        Severity::Critical => "critical",
    };
    sqlx::query(
        "INSERT INTO omz.proxmox_alerts (id, host_id, kind, severity, target, message, since) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO UPDATE SET message = EXCLUDED.message",
    )
    .bind(&alert.id)
    .bind(host)
    .bind(alert.kind.as_str())
    .bind(severity)
    .bind(&alert.target)
    .bind(&alert.message)
    .bind(alert.since)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn drop_alert(pool: &PgPool, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM omz.proxmox_alerts WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

pub(crate) async fn settings(conn: impl PgExecutor<'_>) -> Result<Settings> {
    Ok(settings::get(conn, SETTINGS).await?.unwrap_or_default())
}

pub(crate) async fn set_settings(conn: impl PgExecutor<'_>, value: &Settings) -> Result<()> {
    settings::set(conn, SETTINGS, value).await
}

#[cfg(test)]
mod tests {
    use super::clean_name;

    #[test]
    fn names_keep_what_the_table_allows() {
        assert_eq!(clean_name("lab-cluster"), "lab-cluster");
        assert_eq!(clean_name("-pve 1/x"), "pve1x");
        assert_eq!(clean_name("..."), "pve");
        assert_eq!(clean_name(&"n".repeat(80)).len(), 56);
    }
}
