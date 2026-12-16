//! Installing and running the ERP: the runtime service, its host, the site with the company's books, sign-in,
//! the role map, the service account and the webhooks. Changes run one at a time, in the background.

use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use axum::http::StatusCode;
use chrono::Utc;
use omz_core::{AppState, Error, Result, settings};
use omz_runtime::{Health, images};
use omz_setup::Setup;
use omz_setup::endpoints::serve_on_host;
use omz_setup::hostnames::{self, Entry};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::sleep;
use tracing::{info, warn};

use crate::frappe::Frappe;
use crate::model::{ErpError, ErpResult};
use crate::service::{JOB_DIR, JobOutput, Place, failed, tail_lines};
use crate::sso::{self, Sso};
use crate::store::{self, Company, Engine, Phase, Secrets};
use crate::{crypto, keys};

/// The service host registry's name for the ERP, and its host prefix.
pub(crate) const HOST: &str = "erp";
const DEFAULT_UPSTREAM: &str = "127.0.0.1:8480";
const NEW_SITE_LIMIT: Duration = Duration::from_secs(1800);
const STEP_LIMIT: Duration = Duration::from_secs(900);
const BACKUP_LIMIT: Duration = Duration::from_secs(3600);

static SETUP: OnceLock<Setup> = OnceLock::new();
static BUSY: Mutex<()> = Mutex::const_new(());

/// Where the daemon calls the ERP.
pub(crate) fn base_url(engine: &Engine) -> String {
    format!(
        "http://{}",
        engine.upstream.as_deref().unwrap_or(DEFAULT_UPSTREAM)
    )
}

/// The ERP as the OMZ service account, for provisioning people and configuring the site.
pub(crate) async fn service(state: &AppState, engine: &Engine) -> ErpResult<Frappe> {
    let secrets = store::secrets(state, engine).await?;
    let key = secrets.service_key.ok_or_else(|| {
        ErpError::Core(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "erp_not_configured",
            message: "the ERP has no service account yet".to_owned(),
            hint: "An admin runs erp.admin_install again to finish the installation.",
        })
    })?;
    Frappe::new(&base_url(engine), &key)
}

/// Where people open `entry`: its host under `domain`, else the dedicated port at `address`.
pub(crate) fn view_url(entry: &Entry, domain: Option<&str>, address: IpAddr) -> String {
    match domain {
        Some(domain) => format!("https://{}.{domain}", entry.prefix),
        None => format!("https://{}", SocketAddr::new(address, entry.port)),
    }
}

/// The address people open the ERP at: the `erp.url` setting, else its service host.
pub(crate) async fn public_url(state: &AppState) -> Result<Option<String>> {
    if let Some(url) = settings::get::<String>(state.db()?.pool(), store::URL_SETTING).await? {
        return Ok(Some(url.trim_end_matches('/').to_owned()));
    }
    let entries = hostnames::list(state).await?;
    let Some(entry) = entries.into_iter().find(|entry| entry.service == HOST) else {
        return Ok(None);
    };
    Ok(SETUP
        .get()
        .map(|setup| view_url(&entry, setup.current_domain().as_deref(), setup.address())))
}

/// Remembers the running setup, for the domain and address the ERP's host follows.
pub(crate) fn remember(setup: &Setup) {
    if SETUP.set(setup.clone()).is_err() {
        warn!("the ERP already knows the setup");
    }
}

pub(crate) fn busy() -> Error {
    Error::Conflict {
        code: "erp_busy",
        message: "another ERP change is running".to_owned(),
    }
}

fn claim() -> Result<MutexGuard<'static, ()>> {
    BUSY.try_lock().map_err(|_held| busy())
}

/// What `erp.admin_install` takes.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InstallRequest {
    pub(crate) company: Company,
}

/// Starts installing; the work runs in the background and `erp.admin_status` follows it.
pub(crate) async fn install(state: &AppState, request: InstallRequest) -> Result<Engine> {
    let guard = claim()?;
    let current = store::load(state).await?;
    if current.phase == Phase::Installed {
        return Ok(current);
    }
    if request.company.name.trim().is_empty() {
        return Err(Error::BadRequest {
            code: "erp_invalid",
            message: "company.name is required".to_owned(),
        });
    }
    let secrets = match current.secrets.as_deref() {
        Some(_) => store::secrets(state, &current).await?,
        None => Secrets::generate()?,
    };
    let sealed = store::seal(state, &secrets).await?;
    let engine = store::update(state, |engine| {
        engine.phase = Phase::Installing;
        engine.enabled = true;
        engine.step = Some("starting".to_owned());
        engine.error = None;
        engine.company = Some(request.company.clone());
        engine.secrets = Some(sealed);
    })
    .await?;
    let state = state.clone();
    tokio::spawn(async move {
        let _guard = guard;
        if let Err(error) = run_install(&state, secrets).await {
            warn!(%error, "the ERP installation failed");
            let saved = store::update(&state, |engine| {
                engine.phase = Phase::Failed;
                engine.error = Some(error.to_string());
            })
            .await;
            if let Err(error) = saved {
                warn!(%error, "cannot record the failed installation");
            }
        }
    });
    Ok(engine)
}

async fn step(state: &AppState, text: &str) -> Result<()> {
    info!(step = text, "ERP installation");
    store::update(state, |engine| engine.step = Some(text.to_owned()))
        .await
        .map(drop)
}

#[cfg_attr(test, mutants::skip)]
async fn run_install(state: &AppState, secrets: Secrets) -> Result<()> {
    let place = Place::new(state.config());
    step(state, "starting the ERP").await?;
    place.up(&secrets).await?;
    step(state, "giving the ERP its address").await?;
    let entry = serve_on_host(state, HOST, HOST, &place.spec(&secrets), "http")
        .await
        .map_err(|error| failed("get an address", &error.to_string()))?;
    store::update(state, |engine| {
        engine.upstream = Some(entry.upstream.clone());
        engine.image = Some(images::ERP.to_owned());
    })
    .await?;
    place.wait_ready().await?;
    step(state, "creating the books").await?;
    finished(
        "create the site",
        &place.job("new-site", &["new-site"], NEW_SITE_LIMIT).await?,
    )?;
    step(state, "configuring sign-in, roles and the company").await?;
    configure(state, &place, true).await?;
    store::update(state, |engine| {
        engine.phase = Phase::Installed;
        engine.step = None;
        engine.error = None;
        engine.installed_at = Some(Utc::now());
    })
    .await?;
    info!("the ERP is installed");
    Ok(())
}

fn finished(what: &str, output: &JobOutput) -> Result<()> {
    if output.success {
        Ok(())
    } else {
        Err(failed(what, &tail_lines(&output.log)))
    }
}

/// What the site configuration answers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(crate) struct Configured {
    #[serde(default)]
    pub(crate) company: Option<String>,
    #[serde(default)]
    pub(crate) currency: Option<String>,
    #[serde(default)]
    pub(crate) service_key: Option<String>,
}

/// The input of the bridge's `configure`.
pub(crate) fn site_config(
    company: Option<&Company>,
    url: Option<&str>,
    sso: Option<&Sso>,
    hook: Option<(&str, &str)>,
    role_map: Option<&Value>,
    issue_key: bool,
) -> Value {
    json!({
        "company": company.map(|c| json!({
            "name": c.name, "abbr": c.abbr, "currency": c.currency, "country": c.country, "timezone": c.timezone,
        })),
        "host_name": url,
        "role_map": role_map,
        "sso": sso.map(Sso::json),
        "hooks": hook.map(|(url, secret)| json!({"url": url, "secret": secret})),
        "issue_service_key": issue_key,
    })
}

/// Where the ERP sends webhooks: the `erp.hook_url` setting, else the daemon's internal listener, which the
/// ERP reaches on podman's host network. Without either (K3s), no webhooks.
async fn hook_url(state: &AppState, place: &Place) -> Result<Option<String>> {
    if let Some(url) = settings::get::<String>(state.db()?.pool(), store::HOOK_URL_SETTING).await? {
        return Ok(Some(url));
    }
    Ok((!place.is_k3s()).then(|| format!("{}/api/v1/erp/hooks", omz_services::INTERNAL_URL)))
}

/// Applies the host name, sign-in, role map and webhooks to the site. With `issue_key`, as a step in the
/// backend container that also issues the service account's key; else through the service account.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn configure(state: &AppState, place: &Place, issue_key: bool) -> Result<()> {
    let engine = store::load(state).await?;
    let mut secrets = store::secrets(state, &engine).await?;
    let url = public_url(state).await?;
    let sso_secret = match &secrets.sso {
        Some(secret) => secret.clone(),
        None => crypto::token()?,
    };
    let sso = match &url {
        Some(url) => Some(sso::ensure(state, url, &sso_secret).await?),
        None => None,
    };
    secrets.sso = Some(sso_secret);
    let hook = hook_url(state, place).await?;
    let role_map: Option<Value> =
        settings::get(state.db()?.pool(), store::ROLE_MAP_SETTING).await?;
    let config = site_config(
        engine.company.as_ref(),
        url.as_deref(),
        sso.as_ref(),
        hook.as_deref().map(|url| (url, secrets.hook.as_str())),
        role_map.as_ref(),
        issue_key,
    );
    let answer = if issue_key {
        let input = format!("{JOB_DIR}/configure-in.json");
        let output = format!("{JOB_DIR}/configure-out.json");
        place
            .put_file(&input, config.to_string().as_bytes())
            .await?;
        finished(
            "configure the site",
            &place
                .job("configure", &["configure", &input, &output], STEP_LIMIT)
                .await?,
        )?;
        place.take_file(&output).await?
    } else {
        let frappe = service(state, &engine).await.map_err(core)?;
        frappe
            .call("omz_bridge.api.reconfigure", &json!({"config": config}))
            .await
            .map_err(core)?
            .to_string()
    };
    let configured: Configured = serde_json::from_str(&answer)
        .map_err(|error| failed("read the site configuration", &error.to_string()))?;
    if let Some(key) = configured.service_key {
        secrets.service_key = Some(key);
    }
    let sealed = store::seal(state, &secrets).await?;
    store::update(state, |engine| {
        engine.secrets = Some(sealed);
        engine.url.clone_from(&url);
        if let Some(currency) = &configured.currency
            && let Some(company) = engine.company.as_mut()
        {
            company.currency = Some(currency.clone());
        }
    })
    .await
    .map(drop)
}

fn core(error: ErpError) -> Error {
    match error {
        ErpError::Core(error) => error,
        ErpError::Invalid { code, message, .. } => Error::BadRequest { code, message },
    }
}

fn installed(engine: &Engine) -> Result<()> {
    if engine.phase == Phase::Installed {
        Ok(())
    } else {
        Err(store::not_installed())
    }
}

/// Turns the ERP on or off; the data stays either way.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn set_enabled(state: &AppState, enabled: bool) -> Result<Engine> {
    let _guard = claim()?;
    let engine = store::load(state).await?;
    installed(&engine)?;
    let place = Place::new(state.config());
    let secrets = store::secrets(state, &engine).await?;
    if enabled {
        place.up(&secrets).await?;
        place.wait_ready().await?;
    } else {
        place.down(&secrets).await?;
    }
    store::update(state, |engine| engine.enabled = enabled).await
}

/// Takes the ERP's processes, host and sign-in client away. The volumes keep the books, so installing again
/// finds them; the secrets stay for that.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn remove(state: &AppState) -> Result<Engine> {
    let _guard = claim()?;
    let engine = store::load(state).await?;
    if engine.secrets.is_some() {
        let secrets = store::secrets(state, &engine).await?;
        Place::new(state.config()).remove(&secrets).await?;
    }
    hostnames::unregister(state, HOST)
        .await
        .map_err(|error| failed("give up its address", &error.to_string()))?;
    if let Err(error) = sso::remove(state).await {
        warn!(%error, "cannot remove the ERP sign-in client");
    }
    sqlx::query("DELETE FROM omz.erp_keys")
        .execute(state.db()?.pool())
        .await?;
    store::update(state, |engine| {
        engine.phase = Phase::Absent;
        engine.enabled = false;
        engine.step = None;
        engine.error = None;
        engine.url = None;
    })
    .await
}

/// The runtime's view of the processes.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn health(state: &AppState, engine: &Engine) -> Health {
    match store::secrets(state, engine).await {
        Ok(secrets) => Place::new(state.config()).health(&secrets).await,
        Err(_absent) => Health::Missing,
    }
}

/// Backs up the database and files; returns the backup's id.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn backup(state: &AppState) -> Result<String> {
    let _guard = claim()?;
    keys::running(state).await.map_err(core)?;
    let place = Place::new(state.config());
    finished(
        "back up",
        &place.job("backup", &["backup"], BACKUP_LIMIT).await?,
    )?;
    let listed = place.exec(&["omz-erp", "backups"], None).await?;
    backup_ids(&listed)
        .into_iter()
        .next_back()
        .ok_or_else(|| failed("find the new backup", ""))
}

/// Every backup id, oldest first.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn backups(state: &AppState) -> Result<Vec<String>> {
    keys::running(state).await.map_err(core)?;
    let listed = Place::new(state.config())
        .exec(&["omz-erp", "backups"], None)
        .await?;
    Ok(backup_ids(&listed))
}

/// The ids in a listing of the backup directory: the time stamp each database dump starts with.
pub(crate) fn backup_ids(listing: &str) -> Vec<String> {
    let mut ids: Vec<String> = listing
        .lines()
        .filter_map(|line| line.trim().strip_suffix("-database.sql.gz"))
        .filter_map(|stem| {
            let id: String = stem
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '_')
                .collect();
            (id.len() >= 15).then_some(id)
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Restores backup `id`, migrates, configures the site again with a new service key and forgets every
/// person's key, which the restored books may not hold.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn restore(state: &AppState, id: &str) -> Result<()> {
    let _guard = claim()?;
    keys::running(state).await.map_err(core)?;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit() || c == '_') {
        return Err(Error::BadRequest {
            code: "invalid_backup",
            message: "the backup id is the time stamp erp.admin_backups lists".to_owned(),
        });
    }
    let place = Place::new(state.config());
    finished(
        "restore",
        &place.job("restore", &["restore", id], BACKUP_LIMIT).await?,
    )?;
    finished(
        "migrate",
        &place.job("migrate", &["migrate"], BACKUP_LIMIT).await?,
    )?;
    configure(state, &place, true).await?;
    sqlx::query("DELETE FROM omz.erp_keys")
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

/// Applies the current address, sign-in, role map and webhooks again.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn reconfigure(state: &AppState) -> Result<()> {
    let _guard = claim()?;
    let engine = store::load(state).await?;
    installed(&engine)?;
    configure(state, &Place::new(state.config()), false).await
}

/// At start: the ERP's permissions join the catalog, an installed ERP runs (on a new image, migrated), and
/// its address follows the server's domain.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn boot(state: AppState) {
    register_access(&state).await;
    if let Err(error) = revive(&state).await {
        warn!(%error, "cannot start the ERP");
    }
    let Some(setup) = SETUP.get() else {
        return;
    };
    let mut domain = setup.domain();
    while domain.changed().await.is_ok() {
        let engine = store::load(&state).await.unwrap_or_default();
        if engine.phase != Phase::Installed || !engine.enabled {
            continue;
        }
        info!("the domain changed; configuring the ERP for its new address");
        if let Err(error) = reconfigure(&state).await {
            warn!(%error, "cannot move the ERP to the new address");
        }
    }
}

#[cfg_attr(test, mutants::skip)]
async fn register_access(state: &AppState) {
    omz_identity::announce(&crate::access());
    for _ in 0..20 {
        match omz_identity::register_module(state, &crate::access()).await {
            Ok(()) => return,
            Err(error) => warn!(%error, "cannot register the ERP permissions yet"),
        }
        sleep(Duration::from_secs(30)).await;
    }
}

#[cfg_attr(test, mutants::skip)]
async fn revive(state: &AppState) -> Result<()> {
    let engine = store::load(state).await?;
    if engine.phase == Phase::Installing {
        store::update(state, |engine| {
            engine.phase = Phase::Failed;
            engine.error =
                Some("the server stopped during the installation; install again".to_owned());
        })
        .await?;
        return Ok(());
    }
    if engine.phase != Phase::Installed || !engine.enabled {
        return Ok(());
    }
    let _guard = claim()?;
    let place = Place::new(state.config());
    let secrets = store::secrets(state, &engine).await?;
    place.up(&secrets).await?;
    if engine.image.as_deref() != Some(images::ERP) {
        info!(image = images::ERP, "the ERP image changed; migrating");
        place.wait_ready().await?;
        finished(
            "migrate",
            &place.job("migrate", &["migrate"], BACKUP_LIMIT).await?,
        )?;
        store::update(state, |engine| engine.image = Some(images::ERP.to_owned())).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use omz_setup::hostnames::Entry;
    use serde_json::json;

    use super::{DEFAULT_UPSTREAM, backup_ids, base_url, site_config, view_url};
    use crate::sso::Sso;
    use crate::store::{Company, Engine};

    #[test]
    fn the_erp_is_called_at_its_upstream() {
        let mut engine = Engine::default();
        assert_eq!(base_url(&engine), format!("http://{DEFAULT_UPSTREAM}"));
        engine.upstream = Some("10.43.0.9:8480".to_owned());
        assert_eq!(base_url(&engine), "http://10.43.0.9:8480");
    }

    #[test]
    fn people_open_the_host_or_the_dedicated_port() {
        let entry = Entry {
            service: "erp".to_owned(),
            prefix: "erp".to_owned(),
            upstream: "127.0.0.1:8480".to_owned(),
            port: 7447,
        };
        let address = "192.0.2.4".parse().unwrap();
        assert_eq!(
            view_url(&entry, Some("example.com"), address),
            "https://erp.example.com"
        );
        assert_eq!(view_url(&entry, None, address), "https://192.0.2.4:7447");
    }

    #[test]
    fn backups_are_listed_by_time_stamp() {
        let listing = "20261216_101500-erp_local-database.sql.gz\n20261216_101500-erp_local-files.tar\n\
                       20261215_090000-erp_local-database.sql.gz\nnotes.txt\n12-database.sql.gz\n";
        assert_eq!(backup_ids(listing), ["20261215_090000", "20261216_101500"]);
        assert_eq!(backup_ids(""), Vec::<String>::new());
    }

    #[test]
    fn the_site_config_carries_every_part() {
        let company = Company {
            name: "Example Works".to_owned(),
            abbr: None,
            currency: Some("USD".to_owned()),
            country: None,
            timezone: None,
        };
        let sso = Sso {
            client_id: "omz-erp".to_owned(),
            client_secret: "s".to_owned(),
            base_url: "b".to_owned(),
            authorize_url: "a".to_owned(),
        };
        let map = json!({"erp:read": ["OMZ Reader"]});
        let config = site_config(
            Some(&company),
            Some("https://erp.example.com"),
            Some(&sso),
            Some(("http://h", "k")),
            Some(&map),
            true,
        );
        assert_eq!(config["company"]["name"], "Example Works");
        assert_eq!(config["host_name"], "https://erp.example.com");
        assert_eq!(config["sso"]["client_id"], "omz-erp");
        assert_eq!(config["hooks"], json!({"url": "http://h", "secret": "k"}));
        assert_eq!(config["role_map"], map);
        assert_eq!(config["issue_service_key"], true);
        let bare = site_config(None, None, None, None, None, false);
        assert!(bare["company"].is_null() && bare["sso"].is_null() && bare["hooks"].is_null());
        assert_eq!(bare["issue_service_key"], false);
    }
}
