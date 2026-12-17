//! `services.backup` and `services.restore`: a module's data as a `pg_dump` archive.
//! Archives live under `<data_dir>/backups/<id>/`.
//! An installed service module's data is its schema in the server's database.
//! A built-in engine's is its own database (see [`crate::engines`]), unless the engine
//! backs up its data itself through [`crate::engines::OwnBackup`].

use std::io;
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, NaiveDateTime, Utc};
use omz_core::{Actor, AppState, Error, Result, audit};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::fs;
use tokio::process::Command;
use tokio::spawn;
use tracing::{info, warn};
use url::Url;
use utoipa::ToSchema;

use crate::database::server_url;
use crate::engines::{self, Engine, EngineDatabase, OwnBackup};
use crate::store::Row;
use crate::{install, runtime, store};

const ADMIN: &str = "services:admin";

/// A backup file of a module.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Backup {
    /// Module id.
    pub id: String,
    /// The file name under `<data_dir>/backups/<id>/`, which `services.restore` takes.
    pub file: String,
    pub bytes: u64,
    pub created_at: DateTime<Utc>,
}

/// Every kept backup, newest first; there is only ever one page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct BackupList {
    items: Vec<Backup>,
    next_cursor: Option<String>,
}

/// Which module's backups to list.
#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ListQuery {
    /// Only this module's backups.
    module: Option<String>,
}

/// Which backup to restore.
#[derive(Debug, Default, Deserialize, ToSchema)]
pub(crate) struct RestoreBody {
    /// A file name `services.backup` answered.
    file: String,
}

/// What a restore put back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Restored {
    id: String,
    file: String,
    finished_at: DateTime<Utc>,
}

/// Where a module keeps its data, and how to stop and start what uses it.
#[derive(Debug)]
enum Holder {
    Engine {
        engine: &'static dyn Engine,
        database: EngineDatabase,
    },
    Schema {
        row: Box<Row>,
    },
}

/// Who writes and reads a module's backups.
enum Keeper {
    /// An engine that backs up its own data.
    Own(&'static dyn OwnBackup),
    /// `pg_dump` and `pg_restore`, on the data [`Holder`] names.
    Postgres(Holder),
}

#[utoipa::path(post, path = "/api/v1/services/{id}/backups", tag = "services", operation_id = "services.backup",
    summary = "Back up a module's data: an installed service module's schema or a built-in engine's database (admin)",
    description = "Writes a pg_dump archive under the server's data directory and answers its file name, which services.restore takes. An engine that keeps its data outside PostgreSQL (the ERP) writes its own archive there instead. The module keeps running.",
    params(("id" = String, Path, description = "Module id")),
    responses((status = 201, body = Backup)))]
pub(crate) async fn backup(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Backup>)> {
    actor.require(ADMIN)?;
    let made = finish(async move { create(&state, &id).await }).await?;
    Ok((StatusCode::CREATED, Json(made)))
}

#[utoipa::path(post, path = "/api/v1/services/{id}/restore", tag = "services", operation_id = "services.restore",
    summary = "Replace a module's data with a backup services.backup made (admin)",
    description = "Stops the module, restores the archive over its schema or database, and starts it again; an engine that wrote its own archive restores it itself. Data written after the backup is lost.",
    params(("id" = String, Path, description = "Module id")),
    request_body = RestoreBody,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, body = Restored)))]
pub(crate) async fn restore(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Result<Json<Restored>> {
    actor.require(ADMIN)?;
    let wanted: RestoreBody =
        serde_json::from_slice(&bytes).map_err(|error| Error::BadRequest {
            code: "invalid_body",
            message: format!("send {{\"file\": \"<name services.backup answered>\"}}: {error}"),
        })?;
    let restored = finish(async move { put_back(&state, &id, &wanted.file).await }).await?;
    Ok(Json(restored))
}

#[utoipa::path(get, path = "/api/v1/services/backups", tag = "services", operation_id = "services.backups_list",
    summary = "List the backups kept on the server, newest first, for every module or one (admin)",
    params(ListQuery),
    responses((status = 200, body = BackupList)))]
pub(crate) async fn backups_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<ListQuery>,
) -> Result<Json<BackupList>> {
    actor.require(ADMIN)?;
    let root = state.config().data_dir.join("backups");
    let ids = match query.module {
        Some(id) => vec![id],
        None => module_dirs(&root).await?,
    };
    let mut items = Vec::new();
    for id in ids.iter().filter(|id| is_id(id)) {
        items.extend(kept(&root, id).await?);
    }
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(a.file.cmp(&b.file)));
    Ok(Json(BackupList {
        items,
        next_cursor: None,
    }))
}

#[utoipa::path(delete, path = "/api/v1/services/{id}/backups/{file}", tag = "services", operation_id = "services.backup_delete",
    summary = "Delete a backup services.backup made (admin)",
    params(("id" = String, Path, description = "Module id"), ("file" = String, Path, description = "The file name services.backup answered")),
    responses((status = 204, description = "Deleted"), (status = 400, description = "invalid_backup: not the name of a backup of the module"),
        (status = 404, description = "No such backup")))]
pub(crate) async fn backup_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, file)): Path<(String, String)>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let path = existing(&state, &id, &file).await?;
    fs::remove_file(&path)
        .await
        .map_err(|error| Error::Domain {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "backup_failed",
            message: format!("cannot delete {file}: {error}"),
            hint: "Check that the server may write to its data directory.",
        })?;
    info!(module = id, file, "backup deleted");
    audit::record(
        state.db()?.pool(),
        &actor,
        "services.backup_deleted",
        &format!("services:{id}"),
        &json!({"file": file}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The directories under `root`, one per module that has backups.
async fn module_dirs(root: &FsPath) -> Result<Vec<String>> {
    let mut entries = match fs::read_dir(root).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(unreadable(&error)),
    };
    let mut ids = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(|e| unreadable(&e))? {
        if entry.file_type().await.is_ok_and(|kind| kind.is_dir())
            && let Some(name) = entry.file_name().to_str()
        {
            ids.push(name.to_owned());
        }
    }
    Ok(ids)
}

/// The backups of `id` under `root`.
async fn kept(root: &FsPath, id: &str) -> Result<Vec<Backup>> {
    let mut entries = match fs::read_dir(root.join(id)).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(unreadable(&error)),
    };
    let mut found = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(|e| unreadable(&e))? {
        let Some(file) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(meta) = entry.metadata().await else {
            continue;
        };
        if !meta.is_file() || !is_backup_of(id, &file) {
            continue;
        }
        let created_at = made_at(id, &file)
            .or_else(|| meta.modified().ok().map(DateTime::<Utc>::from))
            .unwrap_or_default();
        found.push(Backup {
            id: id.to_owned(),
            bytes: meta.len(),
            file,
            created_at,
        });
    }
    Ok(found)
}

/// When `services.backup` made `file`, read from its name.
pub(crate) fn made_at(id: &str, file: &str) -> Option<DateTime<Utc>> {
    let stamp = file
        .strip_prefix(id)?
        .strip_prefix('-')?
        .strip_suffix(".dump")?;
    NaiveDateTime::parse_from_str(stamp, "%Y%m%dT%H%M%S%3fZ")
        .ok()
        .map(|at| at.and_utc())
}

/// Whether `id` can name a module: lower case letters, digits and `_`, starting with a letter.
pub(crate) fn is_id(id: &str) -> bool {
    id.len() >= 2
        && id.len() <= 31
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn unreadable(error: &io::Error) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "backup_failed",
        message: format!("cannot read the backups: {error}"),
        hint: "Check that the server may read its data directory.",
    }
}

/// Runs `work` to its end even when the caller goes away, since stopping halfway leaves a module down.
async fn finish<T: Send + 'static>(
    work: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    spawn(work).await.map_err(|error| Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "backup_failed",
        message: format!("the backup or restore stopped: {error}"),
        hint: "Check the server log, then services.get or the module's status.",
    })?
}

async fn keeper(state: &AppState, id: &str) -> Result<Keeper> {
    if let Some(own) = engines::find(id).and_then(|engine| engine.own_backup()) {
        return Ok(Keeper::Own(own));
    }
    holder(state, id).await.map(Keeper::Postgres)
}

async fn holder(state: &AppState, id: &str) -> Result<Holder> {
    if let Some(engine) = engines::find(id) {
        let database = engines::engine_database(state, id)
            .await?
            .ok_or(Error::NotFound {
                what: "engine database",
            })?;
        return Ok(Holder::Engine { engine, database });
    }
    let row = store::get(state.db()?.pool(), id).await?;
    if !row.manifest.database {
        return Err(Error::BadRequest {
            code: "no_module_data",
            message: format!("{id} keeps no data in the server's database"),
        });
    }
    Ok(Holder::Schema { row: Box::new(row) })
}

/// The connection string and the arguments that pick the module's data out of it.
fn source(state: &AppState, id: &str, holder: &Holder) -> Result<(Url, Vec<String>)> {
    let server = server_url(state)?;
    match holder {
        Holder::Engine { database, .. } => {
            let url = database.url(&server).ok_or_else(|| no_url(id))?;
            Ok((url, vec!["--no-owner".to_owned()]))
        }
        Holder::Schema { .. } => Ok((
            for_libpq(&server),
            vec![format!("--schema={id}"), "--no-owner".to_owned()],
        )),
    }
}

pub(crate) fn backup_dir(data_dir: &FsPath, id: &str) -> PathBuf {
    data_dir.join("backups").join(id)
}

pub(crate) fn file_name(id: &str, at: DateTime<Utc>) -> String {
    format!("{id}-{}.dump", at.format("%Y%m%dT%H%M%S%3fZ"))
}

/// Whether `file` is a plain file name of a backup of `id`, with no directory in it.
pub(crate) fn is_backup_of(id: &str, file: &str) -> bool {
    FsPath::new(file).file_name().and_then(|name| name.to_str()) == Some(file)
        && file
            .strip_prefix(id)
            .and_then(|rest| rest.strip_prefix('-'))
            .and_then(|rest| rest.strip_suffix(".dump"))
            .is_some_and(|stamp| !stamp.is_empty() && !stamp.contains(".."))
}

async fn create(state: &AppState, id: &str) -> Result<Backup> {
    let keeper = keeper(state, id).await?;
    let dir = backup_dir(&state.config().data_dir, id);
    fs::create_dir_all(&dir)
        .await
        .map_err(|error| failed(&error))?;
    let created_at = Utc::now();
    let file = file_name(id, created_at);
    let path = dir.join(&file);
    match keeper {
        Keeper::Own(own) => own.backup(state, &path).await?,
        Keeper::Postgres(holder) => dump(state, id, &holder, &path).await?,
    }
    let bytes = fs::metadata(&path)
        .await
        .map_err(|error| failed(&error))?
        .len();
    info!(module = id, file, bytes, "backed up");
    Ok(Backup {
        id: id.to_owned(),
        file,
        bytes,
        created_at,
    })
}

async fn dump(state: &AppState, id: &str, holder: &Holder, path: &FsPath) -> Result<()> {
    let (url, options) = source(state, id, holder)?;
    let mut args = vec![
        "--format=custom".to_owned(),
        format!("--file={}", path.display()),
    ];
    args.extend(options);
    run_tool("pg_dump", &url, &args).await
}

async fn put_back(state: &AppState, id: &str, file: &str) -> Result<Restored> {
    let path = existing(state, id, file).await?;
    match keeper(state, id).await? {
        Keeper::Own(own) => own.restore(state, &path).await?,
        Keeper::Postgres(holder) => load(state, id, &holder, &path).await?,
    }
    info!(module = id, file, "restored");
    Ok(Restored {
        id: id.to_owned(),
        file: file.to_owned(),
        finished_at: Utc::now(),
    })
}

/// The path of the backup `file` of `id`, which must be one `services.backup` made.
async fn existing(state: &AppState, id: &str, file: &str) -> Result<PathBuf> {
    if !is_id(id) || !is_backup_of(id, file) {
        return Err(Error::field(
            "invalid_backup",
            "file",
            format!("{file} is not the name of a backup of {id}"),
        ));
    }
    let path = backup_dir(&state.config().data_dir, id).join(file);
    if !fs::try_exists(&path).await.unwrap_or(false) {
        return Err(Error::NotFound { what: "backup" });
    }
    Ok(path)
}

/// Restores the archive at `path` over the data `holder` names, with what uses it stopped meanwhile.
async fn load(state: &AppState, id: &str, holder: &Holder, path: &FsPath) -> Result<()> {
    let (url, options) = source(state, id, holder)?;
    let mut args = vec![
        "--clean".to_owned(),
        "--if-exists".to_owned(),
        "--single-transaction".to_owned(),
        "--exit-on-error".to_owned(),
    ];
    args.extend(options);
    if let Holder::Schema { row } = holder
        && let Some(role) = &row.db_role
    {
        args.push(format!("--role={role}"));
    }
    args.push(path.display().to_string());
    stop(state, holder).await?;
    let restored = run_tool("pg_restore", &url, &args).await;
    let started = start(state, holder).await;
    restored?;
    started
}

async fn stop(state: &AppState, holder: &Holder) -> Result<()> {
    match holder {
        Holder::Engine { engine, .. } => engine.stop(state).await,
        Holder::Schema { row } => runtime::stop(state, &row.manifest, row.port()).await,
    }
}

async fn start(state: &AppState, holder: &Holder) -> Result<()> {
    match holder {
        Holder::Engine { engine, .. } => engine.start(state).await,
        Holder::Schema { row } => install::start_process(state, row).await,
    }
}

/// `url` with only the parameters libpq knows: `sslmode`, not the pool's own settings.
pub(crate) fn for_libpq(url: &Url) -> Url {
    let tls: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| key == "sslmode")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    let mut kept = url.clone();
    kept.set_query(None);
    if !tls.is_empty() {
        kept.query_pairs_mut().extend_pairs(tls);
    }
    kept
}

/// The connection string without its password, which goes in `PGPASSWORD` instead of the command line.
pub(crate) fn split_password(url: &Url) -> (Url, Option<String>) {
    let password = url
        .password()
        .map(|encoded| percent_decode_str(encoded).decode_utf8_lossy().into_owned());
    let mut bare = url.clone();
    if bare.set_password(None).is_err() {
        return (url.clone(), password);
    }
    (bare, password)
}

/// Runs `pg_dump` or `pg_restore` against `url` and fails with what it wrote when it exits non-zero.
#[cfg_attr(test, mutants::skip)]
async fn run_tool(program: &str, url: &Url, args: &[String]) -> Result<()> {
    let (bare, password) = split_password(url);
    let mut command = Command::new(program);
    command
        .arg(format!("--dbname={bare}"))
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if let Some(password) = password {
        command.env("PGPASSWORD", password);
    }
    let output = command.output().await.map_err(|error| Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "backup_tool_missing",
        message: format!("cannot run {program}: {error}"),
        hint: "Install the PostgreSQL client tools (pg_dump and pg_restore) of the database's major version or newer.",
    })?;
    if output.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    warn!(program, status = ?output.status, text, "backup tool failed");
    Err(Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "backup_failed",
        message: format!("{program} failed: {text}"),
        hint: "A version mismatch needs PostgreSQL client tools of the database's major version or newer.",
    })
}

fn no_url(id: &str) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "backup_failed",
        message: format!("no connection string for the database of {id}"),
        hint: "The server's database URL needs a host.",
    }
}

fn failed(error: &io::Error) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "backup_failed",
        message: format!("cannot write the backup: {error}"),
        hint: "Check that the server may write to its data directory.",
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use chrono::{TimeZone, Utc};
    use url::Url;

    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};

    use super::{
        backup_dir, existing, file_name, for_libpq, is_backup_of, is_id, made_at, split_password,
    };

    #[tokio::test]
    async fn a_name_that_is_no_backup_fails_on_the_file_field() {
        let state = AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap();
        let error = existing(&state, "tasks", "../server.toml")
            .await
            .unwrap_err()
            .body()
            .error;
        assert_eq!(error.code, "invalid_backup");
        assert_eq!(error.fields.into_keys().collect::<Vec<_>>(), ["file"]);
    }

    #[tokio::test]
    async fn a_module_id_that_climbs_out_is_no_backup() {
        let state = AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap();
        for (id, file) in [
            ("..", "..-1.dump"),
            ("a/b", "a/b-1.dump"),
            ("Tasks", "Tasks-1.dump"),
        ] {
            let error = existing(&state, id, file).await.unwrap_err().body().error;
            assert_eq!(error.code, "invalid_backup", "{id}");
        }
    }

    #[test]
    fn module_ids_are_plain_words() {
        for good in ["erp", "tasks", "zz_keeping2"] {
            assert!(is_id(good), "{good}");
        }
        for bad in [
            "",
            "e",
            "..",
            "a/b",
            "Erp",
            "2fa",
            "_x",
            "a-b",
            &"x".repeat(32),
        ] {
            assert!(!is_id(bad), "{bad}");
        }
    }

    #[test]
    fn backups_are_named_by_module_and_time() {
        let at = Utc.with_ymd_and_hms(2026, 12, 16, 9, 30, 5).unwrap();
        assert_eq!(file_name("tasks", at), "tasks-20261216T093005000Z.dump");
        assert_eq!(made_at("tasks", &file_name("tasks", at)), Some(at));
        assert_eq!(made_at("tasks", "tasks-x.dump"), None);
        assert_eq!(made_at("erp", "tasks-20261216T093005000Z.dump"), None);
        assert_eq!(
            backup_dir(Path::new("/srv/omz"), "tasks"),
            Path::new("/srv/omz/backups/tasks")
        );
    }

    #[test]
    fn only_plain_names_of_the_module_are_backups() {
        assert!(is_backup_of("tasks", "tasks-20261216T093005000Z.dump"));
        for bad in [
            "tasks-.dump",
            "tasks.dump",
            "other-20261216T093005000Z.dump",
            "tasks-1.sql",
            "../tasks-1.dump",
            "tasks-../x.dump",
            "tasks-a..b.dump",
            "x/tasks-1.dump",
        ] {
            assert!(!is_backup_of("tasks", bad), "{bad}");
        }
    }

    #[test]
    fn libpq_gets_only_the_tls_mode() {
        let pool =
            Url::parse("postgres://u:p@h/omz?statement-cache-capacity=100&sslmode=verify-full")
                .unwrap();
        assert_eq!(
            for_libpq(&pool).as_str(),
            "postgres://u:p@h/omz?sslmode=verify-full"
        );
        let bare = Url::parse("postgres://u:p@h/omz?statement-cache-capacity=100").unwrap();
        assert_eq!(for_libpq(&bare).as_str(), "postgres://u:p@h/omz");
    }

    #[test]
    fn the_password_leaves_the_command_line() {
        let url =
            Url::parse("postgres://r:p%40ss@127.0.0.1:5432/omz_tasks?sslmode=require").unwrap();
        let (bare, password) = split_password(&url);
        assert_eq!(
            bare.as_str(),
            "postgres://r@127.0.0.1:5432/omz_tasks?sslmode=require"
        );
        assert_eq!(password.as_deref(), Some("p@ss"));
        let none = Url::parse("postgres://r@127.0.0.1/omz").unwrap();
        assert_eq!(split_password(&none), (none.clone(), None));
    }
}
