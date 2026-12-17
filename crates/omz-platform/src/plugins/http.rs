use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{FromRequest, Multipart, Path, Request, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::error::{DatabaseError, ErrorKind};
use sqlx::types::Json as Stored;
use sqlx::{PgConnection, PgExecutor, Postgres, Transaction};

use super::archive::{File, content_type, unpack};
use super::is_plugin_id;
use super::model::{
    BundleUpload, MANIFEST_FILE, Manifest, PluginIngest, PluginPatch, PluginPut, PluginSummary,
    PluginVersion, RemoteVersion, SourceKind, VersionSource,
};
use crate::audience::{Audience, Viewer};
use crate::body::Body;
use crate::error::{invalid_input, invalid_spec, signed_in};
use crate::paged::Paged;
use crate::settings;

const ADMIN: &str = "platform:admin";
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, sqlx::FromRow)]
struct PluginRow {
    id: String,
    name: String,
    description: String,
    icon: Option<String>,
    enabled: bool,
    #[sqlx(json)]
    audience: Audience,
    current_version: Option<String>,
}

#[derive(Debug, sqlx::FromRow)]
struct VersionRow {
    version: String,
    digest: String,
    url: Option<String>,
    #[sqlx(json)]
    manifest: Manifest,
    created_at: chrono::DateTime<chrono::Utc>,
}

const PLUGIN: &str = "SELECT id, name, description, icon, enabled, audience, current_version FROM omz.platform_plugins";

/// Admins see every plugin; others only the enabled ones that reach them.
fn visible(actor: &Actor, viewer: Option<&Viewer>, plugin: &PluginRow) -> bool {
    actor.can(ADMIN) || (plugin.enabled && plugin.audience.reaches(viewer))
}

async fn summary(conn: &mut PgConnection, plugin: PluginRow) -> Result<PluginSummary> {
    let versions = sqlx::query_as::<_, VersionRow>(
        "SELECT version, digest, url, manifest, created_at FROM omz.platform_plugin_versions \
         WHERE plugin_id = $1 ORDER BY created_at DESC, version",
    )
    .bind(&plugin.id)
    .fetch_all(&mut *conn)
    .await?;
    let contributes = versions
        .iter()
        .find(|v| plugin.current_version.as_ref() == Some(&v.version))
        .map_or_default(|v| v.manifest.contributes.clone());
    let versions = versions
        .into_iter()
        .map(|v| PluginVersion {
            source: VersionSource {
                kind: if v.url.is_some() {
                    SourceKind::Url
                } else {
                    SourceKind::Upload
                },
                url: v.url,
            },
            version: v.version,
            digest: v.digest,
            created_at: v.created_at,
        })
        .collect();
    Ok(PluginSummary {
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        icon: plugin.icon,
        enabled: plugin.enabled,
        audience: plugin.audience,
        current_version: plugin.current_version,
        contributes,
        versions,
    })
}

async fn row(conn: impl PgExecutor<'_>, id: &str) -> Result<PluginRow> {
    let found =
        sqlx::query_as::<_, PluginRow>(sqlx::AssertSqlSafe(format!("{PLUGIN} WHERE id = $1")))
            .bind(id)
            .fetch_optional(conn)
            .await?;
    found.ok_or(Error::NotFound { what: "plugin" })
}

#[utoipa::path(get, path = "/api/v1/platform/plugins", tag = "platform", operation_id = "platform.plugins.list",
    summary = "List plugins: all of them for admins, the enabled ones that reach the caller for others",
    responses((status = 200, body = Paged<PluginSummary>)))]
pub(crate) async fn list(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Paged<PluginSummary>>> {
    signed_in(&actor)?;
    let mut conn = state.db()?.pool().acquire().await?;
    let rows = sqlx::query_as::<_, PluginRow>(sqlx::AssertSqlSafe(format!("{PLUGIN} ORDER BY id")))
        .fetch_all(&mut *conn)
        .await?;
    let viewer = Viewer::of(&state, &actor, rows.iter().map(|p| &p.audience)).await;
    let mut out = Vec::new();
    for plugin in rows
        .into_iter()
        .filter(|p| visible(&actor, viewer.as_ref(), p))
    {
        out.push(summary(&mut conn, plugin).await?);
    }
    Ok(Json(Paged::all(out)))
}

#[utoipa::path(get, path = "/api/v1/platform/plugins/{id}", tag = "platform", operation_id = "platform.plugins.get",
    summary = "Get one plugin with its versions", params(("id" = String, Path)), responses((status = 200, body = PluginSummary)))]
pub(crate) async fn get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<PluginSummary>> {
    signed_in(&actor)?;
    let mut conn = state.db()?.pool().acquire().await?;
    let plugin = row(&mut *conn, &id).await?;
    let viewer = Viewer::of(&state, &actor, [&plugin.audience]).await;
    if !visible(&actor, viewer.as_ref(), &plugin) {
        return Err(Error::NotFound { what: "plugin" });
    }
    Ok(Json(summary(&mut conn, plugin).await?))
}

/// Records the change in the audit log and commits it with the write, answering the plugin as it is now.
async fn audited(
    mut tx: Transaction<'_, Postgres>,
    actor: &Actor,
    id: &str,
    verb: &str,
    data: &Value,
) -> Result<PluginSummary> {
    audit::record(
        &mut *tx,
        actor,
        &format!("platform.plugin.{verb}"),
        &format!("platform/plugins/{id}"),
        data,
    )
    .await?;
    let plugin = row(&mut *tx, id).await?;
    let out = summary(&mut tx, plugin).await?;
    tx.commit().await?;
    Ok(out)
}

#[utoipa::path(put, path = "/api/v1/platform/plugins/{id}", tag = "platform", operation_id = "platform.plugins.put",
    summary = "Register a plugin, or rename it (admin)", params(("id" = String, Path)), request_body = PluginPut,
    responses((status = 200, body = PluginSummary)))]
pub(crate) async fn put(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Body(body): Body<PluginPut>,
) -> Result<Json<PluginSummary>> {
    actor.require(ADMIN)?;
    if !is_plugin_id(&id) {
        return Err(invalid_spec(
            "id",
            "must be 2-4 dot-separated lowercase parts, such as acme.board",
        ));
    }
    if body.name.trim().is_empty() {
        return Err(invalid_spec("name", "must not be empty"));
    }
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query(
        "INSERT INTO omz.platform_plugins (id, name, description, icon, updated_by) VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, icon = EXCLUDED.icon, \
         updated_at = now(), updated_by = EXCLUDED.updated_by",
    )
    .bind(&id)
    .bind(body.name.trim())
    .bind(&body.description)
    .bind(&body.icon)
    .bind(actor.person())
    .execute(&mut *tx)
    .await?;
    let data = json!({ "name": body.name });
    Ok(Json(audited(tx, &actor, &id, "put", &data).await?))
}

#[utoipa::path(patch, path = "/api/v1/platform/plugins/{id}", tag = "platform", operation_id = "platform.plugins.update",
    summary = "Enable or disable a plugin, set its audience or its current version (admin)",
    params(("id" = String, Path)), request_body = PluginPatch, responses((status = 200, body = PluginSummary)))]
pub(crate) async fn patch(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Body(body): Body<PluginPatch>,
) -> Result<Json<PluginSummary>> {
    actor.require(ADMIN)?;
    let mut tx = state.db()?.pool().begin().await?;
    let plugin = row(&mut *tx, &id).await?;
    if let Some(version) = &body.current_version {
        let known: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM omz.platform_plugin_versions WHERE plugin_id = $1 AND version = $2)",
        )
        .bind(&id)
        .bind(version)
        .fetch_one(&mut *tx)
        .await?;
        if !known {
            return Err(invalid_input(
                "current_version",
                "is not a version of this plugin",
            ));
        }
    }
    if body.enabled == Some(true)
        && body
            .current_version
            .as_ref()
            .or(plugin.current_version.as_ref())
            .is_none()
    {
        return Err(Error::Conflict {
            code: "no_version",
            message: "the plugin has no version to run yet".into(),
        });
    }
    sqlx::query(
        "UPDATE omz.platform_plugins SET enabled = $2, audience = $3, current_version = $4, updated_at = now(), \
         updated_by = $5 WHERE id = $1",
    )
    .bind(&id)
    .bind(body.enabled.unwrap_or(plugin.enabled))
    .bind(Stored(body.audience.as_ref().unwrap_or(&plugin.audience)))
    .bind(body.current_version.as_ref().or(plugin.current_version.as_ref()))
    .bind(actor.person())
    .execute(&mut *tx)
    .await?;
    let data = serde_json::to_value(&body)?;
    Ok(Json(audited(tx, &actor, &id, "update", &data).await?))
}

#[utoipa::path(delete, path = "/api/v1/platform/plugins/{id}", tag = "platform", operation_id = "platform.plugins.delete",
    summary = "Delete a plugin and every version of it (admin)", params(("id" = String, Path)),
    responses((status = 204, description = "Deleted")))]
pub(crate) async fn delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let mut tx = state.db()?.pool().begin().await?;
    let gone = sqlx::query("DELETE FROM omz.platform_plugins WHERE id = $1")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    if gone.rows_affected() == 0 {
        return Err(Error::NotFound { what: "plugin" });
    }
    audit::record(
        &mut *tx,
        &actor,
        "platform.plugin.delete",
        &format!("platform/plugins/{id}"),
        &json!({}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A version's label: `^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`.
fn is_version(version: &str) -> bool {
    let mut chars = version.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && version.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || ".+_-".contains(c))
}

/// What a new version is made of before it is stored.
struct Incoming {
    url: Option<String>,
    manifest: Manifest,
    files: Vec<File>,
    warnings: Vec<String>,
}

fn digest_of(incoming: &Incoming) -> Result<String> {
    let mut hash = Sha256::new();
    if let Some(url) = &incoming.url {
        hash.update(url.as_bytes());
        hash.update(serde_json::to_vec(&incoming.manifest)?);
    }
    let mut files: Vec<&File> = incoming.files.iter().collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    for file in files {
        hash.update(file.path.as_bytes());
        hash.update([0]);
        hash.update(Sha256::digest(&file.bytes));
    }
    Ok(hex::encode(hash.finalize()))
}

fn from_bundle(files: Vec<File>) -> Result<Incoming> {
    let manifest = match files.iter().find(|f| f.path == MANIFEST_FILE) {
        Some(file) => serde_json::from_slice(&file.bytes).map_err(|error| {
            invalid_spec(&format!("bundle/{MANIFEST_FILE}"), &error.to_string())
        })?,
        None => Manifest::default(),
    };
    let entry = manifest
        .remote
        .as_ref()
        .and_then(|r| r.entry.clone())
        .unwrap_or_else(|| "remoteEntry.js".into());
    let mut warnings = Vec::new();
    if !files.iter().any(|f| f.path == entry) {
        warnings.push(format!(
            "the bundle has no {entry}, the remote entry clients load"
        ));
    }
    if manifest.exposes.is_empty() {
        warnings.push(format!(
            "no exposes: add {MANIFEST_FILE} with exposes so pages can render the plugin"
        ));
    }
    Ok(Incoming {
        url: None,
        manifest,
        files,
        warnings,
    })
}

async fn from_url(state: &AppState, body: RemoteVersion) -> Result<Incoming> {
    let hosts = settings::value(state.db()?.pool(), settings::URL_HOSTS).await?;
    let hosts: Vec<String> = serde_json::from_value(hosts)?;
    let host = body
        .url
        .strip_prefix("https://")
        .or_else(|| body.url.strip_prefix("http://"))
        .and_then(|rest| rest.split(['/', ':', '?']).next())
        .filter(|host| !host.is_empty())
        .ok_or_else(|| invalid_input("url", "must be an http or https URL"))?;
    if !hosts.is_empty() && !hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
        return Err(invalid_input(
            "url",
            "its host is not in the plugins.url_hosts setting",
        ));
    }
    let mut warnings = Vec::new();
    let manifest = match body.manifest {
        Some(manifest) => manifest,
        None => fetch_manifest(state, &body.url)
            .await
            .unwrap_or_else(|reason| {
                warnings.push(format!(
                    "no manifest read next to the entry ({reason}); the plugin has no exposes yet"
                ));
                Manifest::default()
            }),
    };
    Ok(Incoming {
        url: Some(body.url),
        manifest,
        files: Vec::new(),
        warnings,
    })
}

/// `omegastar-plugin.json` from the folder of the remote entry.
async fn fetch_manifest(state: &AppState, entry: &str) -> Result<Manifest, String> {
    let folder = entry.rsplit_once('/').map_or(entry, |(folder, _)| folder);
    let response = state
        .http()
        .get(format!("{folder}/{MANIFEST_FILE}"))
        .timeout(MANIFEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    response.json().await.map_err(|error| error.to_string())
}

async fn incoming(state: &AppState, request: Request) -> Result<Incoming> {
    let kind = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    if kind.starts_with("application/json") {
        let Body(body) = Body::<RemoteVersion>::from_request(request, state).await?;
        return from_url(state, body).await;
    }
    let bytes = if kind.starts_with("multipart/form-data") {
        let mut form = Multipart::from_request(request, state)
            .await
            .map_err(|e| invalid_input("bundle", &e.body_text()))?;
        let mut found = None;
        while let Some(field) = form
            .next_field()
            .await
            .map_err(|e| invalid_input("bundle", &e.body_text()))?
        {
            if matches!(field.name(), Some("bundle" | "file")) {
                found = Some(
                    field
                        .bytes()
                        .await
                        .map_err(|e| invalid_input("bundle", &e.body_text()))?,
                );
                break;
            }
        }
        found.ok_or_else(|| {
            invalid_input("bundle", "send the archive in a form field named bundle")
        })?
    } else {
        Bytes::from_request(request, state)
            .await
            .map_err(|e| invalid_input("bundle", &e.body_text()))?
    };
    let max_mb = settings::value(state.db()?.pool(), settings::MAX_BUNDLE_MB).await?;
    let max_bytes = max_mb.as_u64().unwrap_or(1).saturating_mul(1 << 20);
    from_bundle(unpack(&bytes, max_bytes)?)
}

async fn store(
    conn: &mut PgConnection,
    actor: &Actor,
    id: &str,
    incoming: &Incoming,
) -> Result<PluginIngest> {
    let digest = digest_of(incoming)?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.platform_plugin_versions WHERE plugin_id = $1",
    )
    .bind(id)
    .fetch_one(&mut *conn)
    .await?;
    let version = incoming
        .manifest
        .version
        .clone()
        .unwrap_or_else(|| format!("r{}", count + 1));
    if !is_version(&version) {
        return Err(invalid_spec(
            "version",
            "must match ^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$",
        ));
    }
    let source = if incoming.url.is_some() {
        "url"
    } else {
        "upload"
    };
    sqlx::query(
        "INSERT INTO omz.platform_plugin_versions (plugin_id, version, source, url, digest, manifest, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(&version)
    .bind(source)
    .bind(&incoming.url)
    .bind(&digest)
    .bind(Stored(&incoming.manifest))
    .bind(actor.person())
    .execute(&mut *conn)
    .await
    .map_err(|error| match error.as_database_error().map(DatabaseError::kind) {
        Some(ErrorKind::UniqueViolation) => Error::Conflict {
            code: "version_exists",
            message: format!("version {version} exists; give the new one another version"),
        },
        Some(_) | None => error.into(),
    })?;
    for file in &incoming.files {
        sqlx::query(
            "INSERT INTO omz.platform_plugin_files (plugin_id, version, path, content_type, bytes) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(id)
        .bind(&version)
        .bind(&file.path)
        .bind(content_type(&file.path))
        .bind(&file.bytes)
        .execute(&mut *conn)
        .await?;
    }
    sqlx::query(
        "UPDATE omz.platform_plugins SET current_version = $2, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(&version)
    .execute(&mut *conn)
    .await?;
    Ok(PluginIngest {
        version,
        digest,
        warnings: incoming.warnings.clone(),
    })
}

#[utoipa::path(post, path = "/api/v1/platform/plugins/{id}/versions", tag = "platform", operation_id = "platform.plugins.version_add",
    summary = "Add a version: a remote entry URL (JSON) or a built .zip / .tar.gz bundle (multipart field bundle, or the raw body); it becomes current (admin)",
    params(("id" = String, Path)),
    request_body(content((RemoteVersion = "application/json"), (BundleUpload = "multipart/form-data"))),
    responses((status = 201, body = PluginIngest)))]
pub(crate) async fn add_version(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    request: Request,
) -> Result<(StatusCode, Json<PluginIngest>)> {
    actor.require(ADMIN)?;
    row(state.db()?.pool(), &id).await?;
    let incoming = incoming(&state, request).await?;
    let mut tx = state.db()?.pool().begin().await?;
    let ingest = store(&mut tx, &actor, &id, &incoming).await?;
    let data = json!({ "version": ingest.version, "digest": ingest.digest, "files": incoming.files.len() });
    audit::record(
        &mut *tx,
        &actor,
        "platform.plugin.version_add",
        &format!("platform/plugins/{id}"),
        &data,
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(ingest)))
}

fn version_current(version: &str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "version_current",
        message: format!("version {version} is the plugin's current version"),
        hint: "Make another version current (platform.plugins.update with current_version), then delete this one.",
    }
}

#[utoipa::path(delete, path = "/api/v1/platform/plugins/{id}/versions/{version}", tag = "platform", operation_id = "platform.plugins.version_delete",
    summary = "Delete one version of a plugin; the current version cannot be deleted (admin)",
    description = "Deletes the version and its stored files. `409 version_current` for the version the plugin runs now: make another one current first, or delete the whole plugin.",
    params(("id" = String, Path), ("version" = String, Path)),
    responses((status = 204, description = "Deleted")))]
pub(crate) async fn delete_version(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, version)): Path<(String, String)>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let mut tx = state.db()?.pool().begin().await?;
    let current: Option<Option<String>> = sqlx::query_scalar(
        "SELECT current_version FROM omz.platform_plugins WHERE id = $1 FOR UPDATE",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    let current = current.ok_or(Error::NotFound { what: "plugin" })?;
    if current.as_deref() == Some(version.as_str()) {
        return Err(version_current(&version));
    }
    let gone = sqlx::query(
        "DELETE FROM omz.platform_plugin_versions WHERE plugin_id = $1 AND version = $2",
    )
    .bind(&id)
    .bind(&version)
    .execute(&mut *tx)
    .await?;
    if gone.rows_affected() == 0 {
        return Err(Error::NotFound {
            what: "plugin version",
        });
    }
    audit::record(
        &mut *tx,
        &actor,
        "platform.plugin.version_delete",
        &format!("platform/plugins/{id}"),
        &json!({ "version": version }),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /plugins/<id>/<path>`: a file of the plugin's current uploaded version.
pub(crate) async fn file(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, path)): Path<(String, String)>,
) -> Result<Response> {
    let pool = state.db()?.pool();
    let plugin = row(pool, &id).await?;
    let viewer = Viewer::of(&state, &actor, [&plugin.audience]).await;
    if !visible(&actor, viewer.as_ref(), &plugin) {
        return Err(Error::NotFound { what: "plugin" });
    }
    let found: Option<(String, Vec<u8>)> = sqlx::query_as(
        "SELECT content_type, bytes FROM omz.platform_plugin_files WHERE plugin_id = $1 AND version = $2 AND path = $3",
    )
    .bind(&id)
    .bind(&plugin.current_version)
    .bind(&path)
    .fetch_optional(pool)
    .await?;
    let (kind, bytes) = found.ok_or(Error::NotFound { what: "file" })?;
    Ok((
        [(CONTENT_TYPE, kind), (CACHE_CONTROL, "no-cache".to_owned())],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::{File, Incoming, digest_of, is_version};
    use crate::plugins::model::Manifest;

    #[test]
    fn versions_are_short_plain_labels() {
        let long = "1".repeat(64);
        for good in ["1.0.0", "r2", "1.0.0+build_7", "A-b", long.as_str()] {
            assert!(is_version(good), "{good}");
        }
        let longer = "1".repeat(65);
        for bad in ["", "../1", "-1", ".1", "1 0", "1/0", longer.as_str()] {
            assert!(!is_version(bad), "{bad}");
        }
    }

    fn bundle(files: &[(&str, &[u8])]) -> Incoming {
        let files = files
            .iter()
            .map(|(path, bytes)| File {
                path: (*path).to_owned(),
                bytes: bytes.to_vec(),
            })
            .collect();
        Incoming {
            url: None,
            manifest: Manifest::default(),
            files,
            warnings: Vec::new(),
        }
    }

    fn remote(url: &str, version: &str) -> Incoming {
        let manifest = Manifest {
            version: Some(version.to_owned()),
            ..Manifest::default()
        };
        Incoming {
            url: Some(url.to_owned()),
            manifest,
            files: Vec::new(),
            warnings: Vec::new(),
        }
    }

    #[test]
    fn digests_follow_the_content_not_the_order() {
        let ab = digest_of(&bundle(&[("a.js", b"1"), ("b.js", b"2")])).unwrap();
        assert_eq!(ab.len(), 64);
        assert!(ab.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            digest_of(&bundle(&[("b.js", b"2"), ("a.js", b"1")])).unwrap(),
            ab
        );
        assert_ne!(
            digest_of(&bundle(&[("a.js", b"1"), ("b.js", b"3")])).unwrap(),
            ab
        );
        assert_ne!(
            digest_of(&bundle(&[("a.js", b"1"), ("c.js", b"2")])).unwrap(),
            ab
        );
        let one = digest_of(&remote("https://a.example/x.js", "1")).unwrap();
        assert_ne!(
            digest_of(&remote("https://b.example/x.js", "1")).unwrap(),
            one
        );
        assert_ne!(
            digest_of(&remote("https://a.example/x.js", "2")).unwrap(),
            one
        );
    }
}
