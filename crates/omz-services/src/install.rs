//! Installing, updating, switching and removing a service module, from its manifest to a running,
//! registered module.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::ops::RangeInclusive;
use std::time::Duration;

use omz_core::config::DAEMON_HOST;
use omz_core::{Actor, AppState, Config, Error, ModuleState, PersonRef, Result, audit, settings};
use omz_identity::kc::{Enabled, KcUser, Keycloak, NewUser, PasswordKind};
use omz_identity::{
    ModuleAccess, PUBLIC_URL_SETTING, create_api_key, register_module, revoke_keys,
    unregister_module,
};
use omz_platform::{
    Audience, HostedPlugin, Manifest as PluginManifest, register_hosted, remove_hosted,
    set_hosted_state,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tracing::warn;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::catalog;
use crate::database::{self, Access};
use crate::engines;
use crate::manifest::{Manifest, invalid};
use crate::openapi::{filter, parse};
use crate::runtime::{self, Fetch, Kind, healthy, wait_healthy};
use crate::store::{self, DB_PASSWORD, MODULE_TOKEN, Row, Source, Status};

/// Where services on this machine reach the server: plain HTTP on the loopback, at `[services] internal_port`.
pub fn internal_url(config: &Config) -> String {
    format!("http://127.0.0.1:{}", config.services.internal_port)
}

/// Where a K3s pod reaches the server: the daemon's address at `[services] internal_port`,
/// which [`internal_addrs`] serves on. None while the address is not known or is the loopback.
pub fn pod_url(config: &Config) -> Option<String> {
    let daemon = config
        .runtime
        .daemon_address
        .filter(|ip| !ip.is_loopback())?;
    Some(format!(
        "http://{}",
        SocketAddr::new(daemon, config.services.internal_port)
    ))
}

/// Every address the server serves modules on: the loopback, and the daemon's address, where the pods
/// reach it. Both on `[services] internal_port`.
pub fn internal_addrs(config: &Config) -> Vec<SocketAddr> {
    let port = config.services.internal_port;
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    match config.runtime.daemon_address {
        Some(daemon) if !daemon.is_loopback() => vec![loopback, SocketAddr::new(daemon, port)],
        Some(_) | None => vec![loopback],
    }
}

/// `HOST` and `OMZ_URL` of a module: the loopback on the host, or every address of a K3s pod.
/// A pod reaches the server by the daemon's name.
pub(crate) fn network(kind: Option<Kind<'_>>, config: &Config) -> (&'static str, String) {
    match kind {
        Some(Kind::K3s { .. }) => (
            "0.0.0.0",
            format!("http://{DAEMON_HOST}:{}", config.services.internal_port),
        ),
        Some(Kind::Systemd { .. }) | None => ("127.0.0.1", internal_url(config)),
    }
}
/// The JWKS that verifies actor tokens, under [`internal_url`] and the public URL.
pub const JWKS_PATH: &str = "/.well-known/jwks.json";
/// Ports the server hands out when a manifest's port is taken or not given.
const PORTS: RangeInclusive<u16> = 17500..=17999;
const HEALTH_LIMIT: Duration = Duration::from_secs(90);
const FETCH_LIMIT: Duration = Duration::from_secs(15);
/// What a module token may do besides administering its own module.
const TOKEN_SCOPES: [&str; 4] = ["people:read", "notify:send", "chat:read", "chat:write"];
const NOTIFY_SEND: &str = "notify:send";

/// `services.install` and `services.update`: a manifest, or where to read one.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
pub struct InstallBody {
    /// The manifest itself.
    #[serde(default)]
    pub manifest: Option<Manifest>,
    /// An `http(s)` URL of a manifest, or an image reference with `/omz-module.json` inside.
    #[serde(default)]
    pub source: Option<String>,
}

/// Whether removing a module also deletes its data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purge {
    Keep,
    Data,
}

/// The plugin id of a module's UI: `service.<id>`, with `-` for `_` since plugin ids have no `_`.
pub(crate) fn plugin_id(id: &str) -> String {
    format!("service.{}", id.replace('_', "-"))
}

fn bad(code: &'static str, message: String) -> Error {
    Error::BadRequest { code, message }
}

async fn resolve(state: &AppState, body: InstallBody) -> Result<(Manifest, Source)> {
    match (body.manifest, body.source) {
        (Some(manifest), None) => Ok((manifest.validated()?, Source::Inline)),
        (None, Some(source)) if source.starts_with("https://") || source.starts_with("http://") => {
            let text = fetch_manifest(state, &source).await?;
            Ok((Manifest::parse(&text)?, Source::Url(source)))
        }
        (None, Some(source)) => {
            let image = catalog::image(&source).to_owned();
            let text = runtime::image_manifest(state, &image).await?;
            Ok((Manifest::parse(&text)?, Source::Image(image)))
        }
        (Some(_), Some(_)) | (None, None) => Err(bad(
            "manifest_or_source",
            "send either manifest or source".into(),
        )),
    }
}

async fn fetch_manifest(state: &AppState, url: &str) -> Result<Vec<u8>> {
    let response = state
        .http()
        .get(url)
        .timeout(FETCH_LIMIT)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|source| Error::Upstream {
            service: "manifest URL",
            source,
        })?;
    Ok(response
        .bytes()
        .await
        .map_err(|source| Error::Upstream {
            service: "manifest URL",
            source,
        })?
        .to_vec())
}

/// `preferred` when no module has it and it is free, else the first free port of [`PORTS`].
pub(crate) fn pick_port(preferred: Option<u16>, taken: &[u16]) -> Option<u16> {
    let free =
        |port: &u16| !taken.contains(port) && TcpListener::bind(("127.0.0.1", *port)).is_ok();
    preferred.filter(free).or_else(|| PORTS.clone().find(free))
}

/// Installs a new module from its manifest.
/// It gets a port, a schema, secrets, an account and permissions.
/// Then it starts, passes its health check, and its operations and UI are registered.
pub(crate) async fn install(state: &AppState, body: InstallBody) -> Result<Row> {
    let (manifest, source) = resolve(state, body).await?;
    let pool = state.db()?.pool();
    if state.module(&manifest.id).is_some() || store::find(pool, &manifest.id).await?.is_some() {
        return Err(Error::Conflict {
            code: "module_exists",
            message: format!("a module with the id {} is already installed", manifest.id),
        });
    }
    let port = pick_port(manifest.runtime.port, &store::ports(pool).await?).ok_or_else(|| {
        bad(
            "no_free_port",
            "every port the server hands out is taken".into(),
        )
    })?;
    let access = provision(state, &manifest).await?;
    store::save(pool, &manifest, &source, port, access.as_ref()).await?;
    bring_up(state, &manifest, Fetch::IfMissing).await?;
    store::get(pool, &manifest.id).await
}

/// Reads the manifest again (from the body, else from where it came from) and redeploys the module.
pub(crate) async fn update(state: &AppState, id: &str, body: InstallBody) -> Result<Row> {
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?;
    let body = match (&body.manifest, &body.source, &row.source) {
        (None, None, Source::Url(url)) => InstallBody {
            source: Some(url.clone()),
            manifest: None,
        },
        (None, None, Source::Image(image)) => InstallBody {
            source: Some(catalog::newer_pin(image).unwrap_or(image).to_owned()),
            manifest: None,
        },
        (None, None, Source::Inline) => {
            return Err(bad(
                "manifest_or_source",
                "this module was installed from a manifest; send the new one".into(),
            ));
        }
        (Some(_) | None, Some(_) | None, _) => body,
    };
    let (manifest, source) = resolve(state, body).await?;
    if manifest.id != row.id {
        return Err(invalid(&format!("id is {}, not {}", manifest.id, row.id)));
    }
    let access = provision(state, &manifest).await?;
    store::save(pool, &manifest, &source, row.port(), access.as_ref()).await?;
    if row.enabled {
        bring_up(state, &manifest, Fetch::Always).await?;
    }
    store::get(pool, id).await
}

async fn provision(state: &AppState, manifest: &Manifest) -> Result<Option<Access>> {
    if !manifest.database {
        return Ok(None);
    }
    let password = store::ensure_secret(state, &manifest.id, DB_PASSWORD).await?;
    Ok(Some(
        database::provision(state, &manifest.id, &password).await?,
    ))
}

/// The rest of an install or update, recording a failure on the module before answering it.
async fn bring_up(state: &AppState, manifest: &Manifest, fetch: Fetch) -> Result<()> {
    let pool = state.db()?.pool();
    store::set_status(pool, &manifest.id, Status::Installing, "").await?;
    match deploy(state, manifest, fetch).await {
        Ok(detail) => store::set_status(pool, &manifest.id, Status::Running, &detail).await,
        Err(error) => {
            store::set_status(pool, &manifest.id, Status::Failed, &error.to_string()).await?;
            Err(error)
        }
    }
}

#[cfg_attr(test, mutants::skip)]
async fn deploy(state: &AppState, manifest: &Manifest, fetch: Fetch) -> Result<String> {
    let row = store::get(state.db()?.pool(), &manifest.id).await?;
    register_module(state, &module_access(manifest)).await?;
    register_module(state, &notify_send()).await?;
    let token = module_token(state, &row).await?;
    let vars = environment(state, &row, &token).await?;
    runtime::deploy(state, manifest, row.port(), &vars, fetch).await?;
    let addr = runtime::address(state, manifest, row.port()).await?;
    wait_healthy(state, addr, &manifest.runtime.health, HEALTH_LIMIT).await?;
    let mut notes = refresh_openapi(state, &row).await?;
    if let Some(note) = register_ui(state, &row).await? {
        notes.push(note);
    }
    Ok(notes.join("; "))
}

/// The module's permissions and role defaults as identity keeps them.
pub(crate) fn module_access(manifest: &Manifest) -> ModuleAccess {
    ModuleAccess {
        id: manifest.id.clone(),
        permissions: manifest.permissions.clone(),
        defaults: manifest.roles.clone(),
    }
}

/// `notify:send`, the permission behind `POST /api/v1/notify/send` that module tokens hold.
pub(crate) fn notify_send() -> ModuleAccess {
    ModuleAccess {
        id: "notify".into(),
        permissions: BTreeMap::from([(
            NOTIFY_SEND.to_owned(),
            "Send notifications to anyone (service modules)".to_owned(),
        )]),
        defaults: BTreeMap::new(),
    }
}

fn service_email(id: &str) -> String {
    format!("{id}@service.invalid")
}

/// The scopes of a module's token: its own module, then [`TOKEN_SCOPES`].
pub(crate) fn token_scopes(id: &str) -> Vec<String> {
    let mut scopes = vec![
        format!("{id}:admin"),
        format!("{id}:write"),
        format!("{id}:read"),
    ];
    scopes.extend(TOKEN_SCOPES.iter().map(|s| (*s).to_owned()));
    scopes
}

/// The module's own account and its `OMZ_MODULE_TOKEN`, made once and kept.
#[cfg_attr(test, mutants::skip)]
async fn module_token(state: &AppState, row: &Row) -> Result<String> {
    let id = &row.id;
    let kc = Keycloak::new(state).await?;
    let user = match row.service_user {
        Some(user) => user,
        None => service_user(&kc, &row.manifest).await?,
    };
    kc.set_enabled(user, Enabled::Yes).await?;
    let scopes = token_scopes(id);
    kc.grant_roles(user, &scopes).await?;
    chat_account(state, row, user).await;
    if let (Some(_), Some(token)) = (row.token_key, store::secret(state, id, MODULE_TOKEN).await?) {
        return Ok(token);
    }
    let key = create_api_key(
        state,
        user,
        &format!("{} module", row.manifest.name),
        &scopes,
    )
    .await?;
    store::put_secret(state, id, MODULE_TOKEN, &key.token).await?;
    store::set_identity(state.db()?.pool(), id, user, key.id).await?;
    Ok(key.token)
}

/// A chat account for the module, so it can post; chat being down only costs the module that.
#[cfg_attr(test, mutants::skip)]
async fn chat_account(state: &AppState, row: &Row, user: Uuid) {
    let person = PersonRef {
        id: user,
        email: service_email(&row.id),
        name: row.manifest.name.clone(),
    };
    if let Err(error) = omz_chat::provision(state, &person, omz_chat::ChatRole::Member).await {
        warn!(module = %row.id, %error, "the module has no chat account");
    }
}

#[cfg_attr(test, mutants::skip)]
async fn service_user(kc: &Keycloak, manifest: &Manifest) -> Result<Uuid> {
    let email = service_email(&manifest.id);
    let found: Vec<KcUser> = kc.list_users(Some(&email), 0, 5).await?;
    if let Some(user) = found
        .into_iter()
        .find(|u| u.email.eq_ignore_ascii_case(&email))
    {
        return Ok(user.id);
    }
    kc.create_user(&NewUser {
        email,
        first_name: person_name(&manifest.name),
        last_name: "Module".into(),
        password: None,
        temporary_password: PasswordKind::Permanent,
        enabled: Enabled::Yes,
        attributes: BTreeMap::from([("omz_service".to_owned(), vec![manifest.id.clone()])]),
    })
    .await
}

/// `name` without the characters Keycloak refuses in a person's name, or the word `Service` when none are left.
pub(crate) fn person_name(name: &str) -> String {
    const REFUSED: &str = "<>&\"$%!#?§;*~/\\|^=[]{}()";
    let kept: String = name
        .chars()
        .filter(|c| !REFUSED.contains(*c) && !c.is_control())
        .collect();
    let kept = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    if kept.is_empty() {
        "Service".to_owned()
    } else {
        kept
    }
}

/// The URL people reach the server at.
pub(crate) async fn public_url(state: &AppState) -> Result<String> {
    let stored: Option<String> = settings::get(state.db()?.pool(), PUBLIC_URL_SETTING).await?;
    Ok(stored
        .or_else(|| {
            state
                .config()
                .domain
                .as_ref()
                .map(|d| format!("https://{d}"))
        })
        .unwrap_or_else(|| format!("https://{}", state.config().listen)))
}

/// Every variable the service starts with.
pub(crate) async fn environment(
    state: &AppState,
    row: &Row,
    token: &str,
) -> Result<Vec<(String, String)>> {
    let manifest = &row.manifest;
    let id = &manifest.id;
    let (host, internal) = network(Kind::of(manifest), state.config());
    let mut vars = vec![
        ("PORT".to_owned(), row.port().to_string()),
        ("HOST".to_owned(), host.to_owned()),
        ("OMZ_URL".to_owned(), internal.clone()),
        ("OMZ_MODULE_ID".to_owned(), id.clone()),
        ("OMZ_MODULE_TOKEN".to_owned(), token.to_owned()),
        ("OMZ_JWKS_URL".to_owned(), format!("{internal}{JWKS_PATH}")),
        ("OMZ_PUBLIC_URL".to_owned(), public_url(state).await?),
        ("OMZ_UI_BASE".to_owned(), format!("/modules/{id}/ui/")),
    ];
    if let Some(access) = row.access() {
        let password = store::ensure_secret(state, id, DB_PASSWORD).await?;
        let tls = engines::database_tls(state).await?;
        let params = database::tls_params(id, manifest.database_driver, &tls);
        let server = database::server_url(state)?;
        let url =
            database::service_url(&server, id, &access, &password, &params).ok_or_else(|| {
                bad(
                    "no_database_host",
                    "the server's database URL has no host".into(),
                )
            })?;
        vars.push(("DATABASE_URL".to_owned(), url.to_string()));
        if let Some(ca) = tls.ca() {
            vars.push(("DATABASE_CA".to_owned(), ca.to_owned()));
        }
        vars.push(("OMZ_DB_SCHEMA".to_owned(), id.clone()));
    }
    for name in &manifest.secrets {
        vars.push((name.clone(), store::ensure_secret(state, id, name).await?));
    }
    Ok(vars)
}

/// Reads the service's `OpenAPI` document and keeps its own operations; notes what was left out.
pub(crate) async fn refresh_openapi(state: &AppState, row: &Row) -> Result<Vec<String>> {
    let manifest = &row.manifest;
    let Some(path) = &manifest.api.openapi else {
        return Ok(Vec::new());
    };
    let addr = runtime::address(state, manifest, row.port()).await?;
    let url = format!("http://{addr}{path}");
    let doc: Value = match state.http().get(&url).timeout(FETCH_LIMIT).send().await {
        Ok(response) if response.status().is_success() => match response.json().await {
            Ok(doc) => doc,
            Err(error) => return Ok(vec![format!("{path} is not JSON: {error}")]),
        },
        Ok(response) => return Ok(vec![format!("{path} answered HTTP {}", response.status())]),
        Err(error) => return Ok(vec![format!("cannot read {path}: {error}")]),
    };
    let kept = filter(&doc, &manifest.id, &manifest.name, &manifest.version);
    let mut notes = Vec::new();
    if let Err(error) = parse(&kept.doc) {
        notes.push(format!("{path} cannot be merged: {error}"));
        return Ok(notes);
    }
    store::set_openapi(state.db()?.pool(), &manifest.id, &kept.doc).await?;
    if !kept.dropped.is_empty() {
        notes.push(format!(
            "left out of the API description (outside {} or not {}.*): {}",
            manifest.prefix(),
            manifest.id,
            kept.dropped.join(", ")
        ));
    }
    Ok(notes)
}

/// Registers the module's UI as the plugin `service.<id>`, read from `omegastar-plugin.json` next to its entry.
pub(crate) async fn register_ui(state: &AppState, row: &Row) -> Result<Option<String>> {
    let manifest = &row.manifest;
    let Some(ui) = &manifest.ui else {
        return Ok(None);
    };
    let folder = ui.plugin.rsplit_once('/').map_or("", |(folder, _)| folder);
    let addr = runtime::address(state, manifest, row.port()).await?;
    let url = format!("http://{addr}{folder}/omegastar-plugin.json");
    let plugin: PluginManifest = match state.http().get(&url).timeout(FETCH_LIMIT).send().await {
        Ok(response) if response.status().is_success() => match response.json().await {
            Ok(plugin) => plugin,
            Err(error) => {
                return Ok(Some(format!(
                    "{folder}/omegastar-plugin.json is not a plugin manifest: {error}"
                )));
            }
        },
        Ok(response) => {
            return Ok(Some(format!(
                "{folder}/omegastar-plugin.json answered HTTP {}; the UI is not registered",
                response.status()
            )));
        }
        Err(error) => {
            return Ok(Some(format!(
                "cannot read {folder}/omegastar-plugin.json: {error}"
            )));
        }
    };
    let entry = ui.plugin.strip_prefix("/ui/").unwrap_or(&ui.plugin);
    register_hosted(
        state,
        &HostedPlugin {
            id: plugin_id(&manifest.id),
            name: manifest.name.clone(),
            description: manifest.description.clone(),
            entry: format!("/modules/{}/ui/{entry}?v={}", manifest.id, manifest.version),
            version: manifest.version.clone(),
            manifest: plugin,
            audience: Audience {
                roles: vec![format!("{}:read", manifest.id)],
                ..Audience::default()
            },
        },
    )
    .await?;
    Ok(None)
}

/// Stores a new value for the declared secret `name` and redeploys a running module so it starts with it.
/// A stopped or failed module gets the value at its next start or update.
pub(crate) async fn set_secret(state: &AppState, id: &str, name: &str, value: &str) -> Result<Row> {
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?;
    if !row.manifest.secrets.iter().any(|s| s == name) {
        return Err(bad(
            "unknown_secret",
            format!("{id} declares no secret {name}; its manifest lists the secrets"),
        ));
    }
    if value.is_empty() || value.contains(['\n', '\r']) {
        return Err(bad(
            "invalid_secret",
            "a secret is one line of text, not empty".into(),
        ));
    }
    store::put_secret(state, id, name, value).await?;
    if row.enabled && matches!(row.status(), Status::Running | Status::Unhealthy) {
        bring_up(state, &row.manifest, Fetch::IfMissing).await?;
    }
    store::get(pool, id).await
}

/// Forgets the value of declared secret `name`, so the module starts again with a newly generated one.
pub(crate) async fn unset_secret(
    state: &AppState,
    actor: &Actor,
    id: &str,
    name: &str,
) -> Result<Row> {
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?;
    if !row.manifest.secrets.iter().any(|s| s == name) {
        return Err(bad(
            "unknown_secret",
            format!("{id} declares no secret {name}; its manifest lists the secrets"),
        ));
    }
    let mut tx = pool.begin().await?;
    store::delete_secret(&mut *tx, id, name).await?;
    audit::record(
        &mut *tx,
        actor,
        "services.secret_unset",
        &format!("services:{id}"),
        &json!({"name": name}),
    )
    .await?;
    tx.commit().await?;
    if row.enabled && matches!(row.status(), Status::Running | Status::Unhealthy) {
        bring_up(state, &row.manifest, Fetch::IfMissing).await?;
    }
    store::get(pool, id).await
}

/// Turns a module on or off: its routes, operations, UI and process.
/// A module whose install failed has no process yet, so only its switch changes until an update deploys it.
pub(crate) async fn set_enabled(state: &AppState, id: &str, wanted: ModuleState) -> Result<Row> {
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?;
    store::set_enabled(pool, id, wanted).await?;
    set_hosted_state(state, &plugin_id(id), wanted).await?;
    if !matches!(row.status(), Status::Failed | Status::Installing) {
        switch_process(state, &row, wanted).await?;
    }
    store::get(pool, id).await
}

#[cfg_attr(test, mutants::skip)]
async fn switch_process(state: &AppState, row: &Row, wanted: ModuleState) -> Result<()> {
    let pool = state.db()?.pool();
    let status = match wanted {
        ModuleState::Enabled => {
            start_process(state, row).await?;
            let health = &row.manifest.runtime.health;
            let addr = runtime::address(state, &row.manifest, row.port()).await?;
            match wait_healthy(state, addr, health, HEALTH_LIMIT).await {
                Ok(()) => Status::Running,
                Err(_unhealthy) => Status::Unhealthy,
            }
        }
        ModuleState::Disabled => {
            runtime::stop(state, &row.manifest, row.port()).await?;
            Status::Stopped
        }
    };
    store::set_status(pool, &row.id, status, &row.detail).await
}

/// Starts a module's process again. A module from an image runs again with fresh variables, as its Deployment
/// was scaled to zero; a unit starts again.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start_process(state: &AppState, row: &Row) -> Result<()> {
    if Kind::of(&row.manifest).is_some_and(|kind| kind.image().is_some()) {
        let token = module_token(state, row).await?;
        let vars = environment(state, row, &token).await?;
        runtime::deploy(state, &row.manifest, row.port(), &vars, Fetch::IfMissing).await
    } else {
        runtime::start(&row.manifest).await
    }
}

/// Removes a module: its process, UI, permissions and account; with [`Purge::Data`] also its schema,
/// database role and secrets.
pub(crate) async fn remove(state: &AppState, id: &str, purge: Purge) -> Result<()> {
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?;
    remove_hosted(state, &plugin_id(id)).await?;
    tear_down(state, &row).await;
    if let Some(user) = row.service_user {
        retire_user(state, &row, user, purge).await;
    }
    if purge == Purge::Data {
        purge_data(state, &row).await?;
    }
    store::delete(pool, id).await
}

/// Stops and deletes the process and the module's roles; what fails is logged, the removal goes on.
#[cfg_attr(test, mutants::skip)]
async fn tear_down(state: &AppState, row: &Row) {
    let stopped = runtime::remove(state, &row.manifest, row.port()).await;
    let unregistered = unregister_module(state, &row.id).await;
    for error in [stopped, unregistered].into_iter().filter_map(Result::err) {
        warn!(module = %row.id, %error, "part of the module could not be removed");
    }
}

async fn purge_data(state: &AppState, row: &Row) -> Result<()> {
    if let Some(access) = row.access() {
        database::purge(state, &row.id, &access).await?;
    }
    store::purge_secrets(state.db()?.pool(), &row.id).await
}

/// Revokes the module's token and switches its account off, or with [`Purge::Data`] deletes the account
/// and its chat account.
#[cfg_attr(test, mutants::skip)]
async fn retire_user(state: &AppState, row: &Row, user: Uuid, purge: Purge) {
    let result = async {
        revoke_keys(state, user).await?;
        let kc = Keycloak::new(state).await?;
        if purge == Purge::Data {
            let person = PersonRef {
                id: user,
                email: service_email(&row.id),
                name: row.manifest.name.clone(),
            };
            if let Err(error) = omz_chat::deactivate(state, &person).await {
                warn!(module = %row.id, %error, "the module's chat account stays");
            }
            kc.delete_user(user).await
        } else {
            kc.set_enabled(user, Enabled::No).await
        }
    }
    .await;
    if let Err(error) = result {
        warn!(module = %row.id, %error, "the module's account could not be retired");
    }
}

/// Moves every enabled add-on installed from an older catalog image to the image the catalog pins
/// now, as an update with no body does. A server upgrade brings its add-ons along this way.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn follow_catalog(state: &AppState) -> Result<()> {
    let pool = state.db()?.pool();
    for row in store::all(pool).await? {
        let Source::Image(image) = &row.source else {
            continue;
        };
        if !row.enabled || catalog::newer_pin(image).is_none() {
            continue;
        }
        if let Err(error) = update(state, &row.id, InstallBody::default()).await {
            warn!(module = %row.id, %error, "moving an add-on to its pinned image failed");
        }
    }
    Ok(())
}

/// Health of every enabled module, written back when it changed; operations read again once healthy.
pub(crate) async fn check_all(state: &AppState) -> Result<()> {
    let pool = state.db()?.pool();
    for row in store::all(pool).await? {
        if !row.enabled || row.status() == Status::Installing {
            continue;
        }
        let now = match runtime::address(state, &row.manifest, row.port()).await {
            Ok(addr) => {
                let url = format!("http://{addr}{}", row.manifest.runtime.health);
                match healthy(state, &url).await {
                    Ok(()) => Status::Running,
                    Err(_reason) => Status::Unhealthy,
                }
            }
            Err(_unknown) => Status::Unhealthy,
        };
        if now != row.status() {
            store::set_status(pool, &row.id, now, &row.detail).await?;
        }
        if now == Status::Running && row.openapi.is_none() {
            refresh_openapi(state, &row).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;

    use omz_core::Config;

    use super::{
        Kind, internal_addrs, internal_url, network, person_name, plugin_id, pod_url,
        service_email, token_scopes,
    };

    #[test]
    fn pods_reach_the_server_at_the_daemon_s_address_and_internal_port() {
        let mut config = Config::default();
        assert_eq!(pod_url(&config), None);
        config.runtime.daemon_address = Some("127.0.0.1".parse().unwrap());
        assert_eq!(pod_url(&config), None);
        config.runtime.daemon_address = Some("192.0.2.5".parse().unwrap());
        assert_eq!(pod_url(&config).as_deref(), Some("http://192.0.2.5:7480"));
        config.services.internal_port = 7580;
        config.runtime.daemon_address = Some("2001:db8::5".parse().unwrap());
        assert_eq!(
            pod_url(&config).as_deref(),
            Some("http://[2001:db8::5]:7580")
        );
    }

    #[test]
    fn modules_on_k3s_reach_the_server_at_the_daemon_s_address() {
        let mut config = Config::default();
        let loopback: SocketAddr = "127.0.0.1:7480".parse().unwrap();
        assert_eq!(internal_addrs(&config), [loopback]);
        config.runtime.daemon_address = Some("192.0.2.5".parse().unwrap());
        let daemon: SocketAddr = "192.0.2.5:7480".parse().unwrap();
        assert_eq!(internal_addrs(&config), [loopback, daemon]);
        config.runtime.daemon_address = Some("127.0.0.1".parse().unwrap());
        assert_eq!(internal_addrs(&config), [loopback]);
        config.runtime.daemon_address = None;
        assert_eq!(internal_addrs(&config), [loopback]);
        let host = ("127.0.0.1", "http://127.0.0.1:7480".to_owned());
        assert_eq!(network(None, &config), host);
        assert_eq!(network(Some(Kind::Systemd { binary: "/p" }), &config), host);
        assert_eq!(
            network(Some(Kind::K3s { image: "x/p:1" }), &config),
            ("0.0.0.0", "http://host.containers.internal:7480".to_owned())
        );
    }

    #[test]
    fn the_internal_port_moves_every_address_modules_reach_the_server_at() {
        let mut config = Config::default();
        config.services.internal_port = 7580;
        assert_eq!(internal_url(&config), "http://127.0.0.1:7580");
        let loopback: SocketAddr = "127.0.0.1:7580".parse().unwrap();
        assert_eq!(internal_addrs(&config), [loopback]);
        assert_eq!(
            network(Some(Kind::Systemd { binary: "/p" }), &config),
            ("127.0.0.1", "http://127.0.0.1:7580".to_owned())
        );
        config.runtime.daemon_address = Some("192.0.2.5".parse().unwrap());
        let daemon: SocketAddr = "192.0.2.5:7580".parse().unwrap();
        assert_eq!(internal_addrs(&config), [loopback, daemon]);
        assert_eq!(
            network(Some(Kind::K3s { image: "x/p:1" }), &config),
            ("0.0.0.0", "http://host.containers.internal:7580".to_owned())
        );
    }

    #[test]
    fn module_accounts_live_under_a_domain_that_never_receives_mail() {
        assert_eq!(service_email("hello"), "hello@service.invalid");
    }

    #[test]
    fn module_accounts_get_names_keycloak_accepts() {
        assert_eq!(person_name("Hello"), "Hello");
        assert_eq!(person_name("Procure (beta) & AP!"), "Procure beta AP");
        assert_eq!(person_name("a\u{7}b  c"), "ab c");
        assert_eq!(person_name("(){}"), "Service");
    }

    #[test]
    fn plugin_ids_fit_the_platform_s_pattern() {
        assert_eq!(plugin_id("hello"), "service.hello");
        assert_eq!(plugin_id("open_procure"), "service.open-procure");
    }

    #[test]
    fn module_tokens_hold_their_module_and_the_shared_services() {
        assert_eq!(
            token_scopes("hello"),
            [
                "hello:admin",
                "hello:write",
                "hello:read",
                "people:read",
                "notify:send",
                "chat:read",
                "chat:write"
            ]
        );
    }
}
