//! Installing and running the ERP: the runtime service, its host, the site with the company's books, sign-in,
//! the role map, the service account and the webhooks. Changes run one at a time, in the background.

use std::net::{IpAddr, SocketAddr};
use std::path::Path as FsPath;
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
use tokio::fs;
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::sleep;
use tracing::{info, warn};

use crate::frappe::Frappe;
use crate::model::{ErpError, ErpResult};
use crate::service::{JOB_DIR, JobOutput, Place, backups_dir, failed, spec, tail_lines};
use crate::sso::{self, Sso};
use crate::store::{self, Company, Engine, Phase, Secrets};
use crate::{crypto, keys};

/// The service host registry's name for the ERP, and its host prefix.
pub(crate) const HOST: &str = "erp";
const DEFAULT_UPSTREAM: &str = "127.0.0.1:8580";
const NEW_SITE_LIMIT: Duration = Duration::from_mins(30);
const STEP_LIMIT: Duration = Duration::from_mins(15);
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
    match BUSY.try_lock() {
        Ok(guard) => Ok(guard),
        // The lock error says only that the lock is held, which `busy` says too.
        Err(_held) => Err(busy()),
    }
}

/// What `erp.admin_install` takes.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InstallRequest {
    pub(crate) company: Company,
}

fn check_company(company: &Company) -> Result<()> {
    if company.name.trim().is_empty() {
        return Err(Error::field(
            "erp_invalid",
            "company.name",
            "A company name is required",
        ));
    }
    Ok(())
}

/// Starts installing; the work runs in the background and `erp.admin_status` follows it.
pub(crate) async fn install(state: &AppState, request: InstallRequest) -> Result<Engine> {
    let guard = claim()?;
    let current = store::load(state).await?;
    if current.phase == Phase::Installed {
        return Ok(current);
    }
    check_company(&request.company)?;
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
    start_at_address(state, &place, &secrets).await?;
    step(state, "creating the books").await?;
    finished(
        "create the site",
        &place.job("new-site", &["new-site"], NEW_SITE_LIMIT).await?,
    )?;
    step(state, "configuring sign-in, roles and the company").await?;
    configure(state, &place, ServiceKey::Issue).await?;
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

/// Starts the processes, gives them their host and waits until the backend takes commands.
#[cfg_attr(test, mutants::skip)]
async fn start_at_address(state: &AppState, place: &Place, secrets: &Secrets) -> Result<()> {
    step(state, "starting the ERP").await?;
    place.up(secrets).await?;
    step(state, "giving the ERP its address").await?;
    let entry = serve_on_host(state, HOST, HOST, &spec(secrets), "http")
        .await
        .map_err(|error| failed("get an address", &error.to_string()))?;
    store::update(state, |engine| {
        engine.upstream = Some(entry.upstream.clone());
        engine.image = Some(images::ERP.to_owned());
    })
    .await?;
    place.wait_ready().await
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

/// Whether configuring the site also issues the service account a new key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ServiceKey {
    Issue,
    Keep,
}

/// What the bridge's `configure` applies to the site.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SiteConfig<'a> {
    pub(crate) company: Option<&'a Company>,
    pub(crate) url: Option<&'a str>,
    pub(crate) sso: Option<&'a Sso>,
    /// Where webhooks go, and the secret they are signed with.
    pub(crate) hook: Option<(&'a str, &'a str)>,
    pub(crate) role_map: Option<&'a Value>,
}

impl SiteConfig<'_> {
    /// The input of the bridge's `configure`.
    pub(crate) fn json(&self, key: ServiceKey) -> Value {
        json!({
            "company": self.company.map(|c| json!({
                "name": c.name, "abbr": c.abbr, "currency": c.currency, "country": c.country, "timezone": c.timezone,
            })),
            "host_name": self.url,
            "role_map": self.role_map,
            "sso": self.sso.map(Sso::json),
            "hooks": self.hook.map(|(url, secret)| json!({"url": url, "secret": secret})),
            "issue_service_key": key == ServiceKey::Issue,
        })
    }
}

/// Where the ERP sends webhooks: the `erp.hook_url` setting,
/// else the daemon's internal listener at the daemon's address. Without that address, no webhooks.
async fn hook_url(state: &AppState) -> Result<Option<String>> {
    if let Some(url) = settings::get::<String>(state.db()?.pool(), store::HOOK_URL_SETTING).await? {
        return Ok(Some(url));
    }
    Ok(omz_services::pod_url(state.config()).map(|root| format!("{root}/api/v1/erp/hooks")))
}

/// Applies the host name, sign-in, role map and webhooks to the site. With [`ServiceKey::Issue`], as a step
/// in the backend container that also issues the service account's key; else through the service account.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn configure(state: &AppState, place: &Place, key: ServiceKey) -> Result<()> {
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
    let hook = hook_url(state).await?;
    let role_map: Option<Value> =
        settings::get(state.db()?.pool(), store::ROLE_MAP_SETTING).await?;
    let config = SiteConfig {
        company: engine.company.as_ref(),
        url: url.as_deref(),
        sso: sso.as_ref(),
        hook: hook.as_deref().map(|url| (url, secrets.hook.as_str())),
        role_map: role_map.as_ref(),
    }
    .json(key);
    let answer = apply(state, place, &engine, &config, key).await?;
    let configured: Configured = serde_json::from_str(&answer)
        .map_err(|error| failed("read the site configuration", &error.to_string()))?;
    keep(state, secrets, &configured, url).await
}

/// Runs the bridge's `configure` with `config` and answers what it wrote.
#[cfg_attr(test, mutants::skip)]
async fn apply(
    state: &AppState,
    place: &Place,
    engine: &Engine,
    config: &Value,
    key: ServiceKey,
) -> Result<String> {
    if key == ServiceKey::Keep {
        let frappe = service(state, engine).await.map_err(core)?;
        return Ok(frappe
            .call("omz_bridge.api.reconfigure", &json!({"config": config}))
            .await
            .map_err(core)?
            .to_string());
    }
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
    place.take_file(&output).await
}

/// Saves the secrets, a newly issued service key and the currency the site settled on.
#[cfg_attr(test, mutants::skip)]
async fn keep(
    state: &AppState,
    mut secrets: Secrets,
    configured: &Configured,
    url: Option<String>,
) -> Result<()> {
    if let Some(key) = &configured.service_key {
        secrets.service_key = Some(key.clone());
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
        ErpError::Invalid {
            code,
            message,
            fields,
        } => Error::Invalid {
            code,
            message,
            fields,
        },
    }
}

fn installed(engine: &Engine) -> Result<()> {
    if engine.phase == Phase::Installed {
        Ok(())
    } else {
        Err(store::not_installed())
    }
}

/// Whether the ERP's processes run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Switch {
    On,
    Off,
}

/// Turns the ERP on or off; the data stays either way.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn set_enabled(state: &AppState, switch: Switch) -> Result<Engine> {
    let _guard = claim()?;
    let engine = store::load(state).await?;
    installed(&engine)?;
    let place = Place::new(state.config());
    let secrets = store::secrets(state, &engine).await?;
    if switch == Switch::On {
        place.up(&secrets).await?;
        place.wait_ready().await?;
    } else {
        place.down(&secrets).await?;
    }
    store::update(state, |engine| engine.enabled = switch == Switch::On).await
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
    forget(state).await?;
    store::update(state, |engine| {
        engine.phase = Phase::Absent;
        engine.enabled = false;
        engine.step = None;
        engine.error = None;
        engine.url = None;
    })
    .await
}

/// Gives up the host, the sign-in client and everyone's key.
#[cfg_attr(test, mutants::skip)]
async fn forget(state: &AppState) -> Result<()> {
    hostnames::unregister(state, HOST)
        .await
        .map_err(|error| failed("give up its address", &error.to_string()))?;
    if let Err(error) = sso::remove(state).await {
        warn!(%error, "cannot remove the ERP sign-in client");
    }
    sqlx::query("DELETE FROM omz.erp_keys")
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

/// The runtime's view of the processes.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn health(state: &AppState, engine: &Engine) -> Health {
    match store::secrets(state, engine).await {
        Ok(secrets) => Place::new(state.config()).health(&secrets).await,
        Err(_absent) => Health::Missing,
    }
}

/// Backs up the books and their files and writes them to `file`, one tar archive with the database dump
/// and the public and private files of that backup.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn archive(state: &AppState, file: &FsPath) -> Result<()> {
    let _guard = claim()?;
    keys::running(state).await.map_err(core)?;
    let place = Place::new(state.config());
    finished(
        "back up",
        &place.job("backup", &["backup"], BACKUP_LIMIT).await?,
    )?;
    let listed = place.exec(&["omz-erp", "backups"], None).await?;
    let id = backup_ids(&listed)
        .into_iter()
        .next_back()
        .ok_or_else(|| failed("find the new backup", ""))?;
    let dir = backups_dir();
    let names = backup_files(&listed, &id);
    let mut argv = vec!["tar", "-C", dir.as_str(), "-cf", "-", "--"];
    argv.extend(names.iter().map(String::as_str));
    let bytes = place.exec_bytes(&argv).await?;
    fs::write(file, bytes)
        .await
        .map_err(|error| failed("write the backup", &error.to_string()))
}

/// Every backup id, oldest first.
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

/// The files of backup `id` in a listing of the backup directory.
pub(crate) fn backup_files(listing: &str, id: &str) -> Vec<String> {
    let prefix = format!("{id}-");
    listing
        .lines()
        .map(str::trim)
        .filter(|name| name.starts_with(&prefix) && !name.contains('/'))
        .map(str::to_owned)
        .collect()
}

/// Replaces the books and their files with the archive `file`, which [`archive`] wrote.
/// Then migrates, configures the site again with a new service key, and forgets every person's key,
/// since the restored books may not hold it.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn restore(state: &AppState, file: &FsPath) -> Result<()> {
    let _guard = claim()?;
    keys::running(state).await.map_err(core)?;
    let bytes = fs::read(file)
        .await
        .map_err(|error| failed("read the backup", &error.to_string()))?;
    let place = Place::new(state.config());
    let dir = backups_dir();
    place.exec(&["mkdir", "-p", dir.as_str()], None).await?;
    let unpacked = place
        .exec(
            &["tar", "-C", dir.as_str(), "--no-same-owner", "-xvf", "-"],
            Some(&bytes),
        )
        .await?;
    let id = backup_ids(&unpacked)
        .into_iter()
        .next_back()
        .ok_or_else(|| failed("read the backup", "it holds no database dump"))?;
    finished(
        "restore",
        &place
            .job("restore", &["restore", &id], BACKUP_LIMIT)
            .await?,
    )?;
    finished(
        "migrate",
        &place.job("migrate", &["migrate"], BACKUP_LIMIT).await?,
    )?;
    configure(state, &place, ServiceKey::Issue).await?;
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
    configure(state, &Place::new(state.config()), ServiceKey::Keep).await
}

/// At start: the ERP's permissions join the catalog, an installed ERP runs (on a new image, migrated),
/// and its address follows the server's domain.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn boot(state: AppState) {
    register_access(&state).await;
    if let Err(error) = revive(&state).await {
        warn!(%error, "cannot start the ERP");
    }
    if let Some(setup) = SETUP.get() {
        follow_domain(&state, setup).await;
    }
}

/// Configures a running ERP for each new domain, until the server stops.
#[cfg_attr(test, mutants::skip)]
async fn follow_domain(state: &AppState, setup: &Setup) {
    let mut domain = setup.domain();
    while domain.changed().await.is_ok() {
        if let Err(error) = move_to_domain(state).await {
            warn!(%error, "cannot move the ERP to the new address");
        }
    }
}

/// Configures a running ERP for the server's current domain.
#[cfg_attr(test, mutants::skip)]
async fn move_to_domain(state: &AppState) -> Result<()> {
    let engine = store::load(state).await?;
    if engine.phase != Phase::Installed || !engine.enabled {
        return Ok(());
    }
    info!("the domain changed; configuring the ERP for its new address");
    reconfigure(state).await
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
    let live = Live {
        state,
        place: &place,
        secrets: &secrets,
    };
    roll_to_pin(&live, engine.image.as_deref(), images::ERP)
        .await
        .map(drop)
}

/// The steps starting an installed ERP takes, apart from where they run, so their order is testable.
pub(crate) trait Roll {
    /// Makes the service's images available while the running pod stays.
    async fn pull(&self) -> Result<()>;
    /// Applies the service as this release wants it; a new image replaces the pod.
    async fn up(&self) -> Result<()>;
    /// Waits until the new pod alone runs and takes commands.
    async fn ready(&self) -> Result<()>;
    async fn migrate(&self) -> Result<JobOutput>;
    /// Records the image the books were migrated on.
    async fn record(&self, image: &str) -> Result<()>;
}

/// Starts an installed ERP on the pinned image `pin`. When the books were last migrated on another image,
/// `recorded`, it pulls first, and once the new pod is ready migrates once and records `pin`. A failed migration
/// leaves `recorded` as it was, so the next start migrates again. Answers whether it migrated.
pub(crate) async fn roll_to_pin(
    roll: &impl Roll,
    recorded: Option<&str>,
    pin: &str,
) -> Result<bool> {
    let changed = recorded != Some(pin);
    if changed {
        info!(?recorded, image = pin, "the ERP image changed; pulling it");
        roll.pull().await?;
    }
    roll.up().await?;
    if changed {
        migrate_to(roll, pin).await?;
    }
    Ok(changed)
}

/// Migrates the books once the new pod is ready, then records `pin`.
async fn migrate_to(roll: &impl Roll, pin: &str) -> Result<()> {
    roll.ready().await?;
    info!(image = pin, "migrating the books to the new image");
    finished("migrate", &roll.migrate().await?)?;
    roll.record(pin).await
}

/// [`Roll`] on the server's runtime and engine state.
struct Live<'a> {
    state: &'a AppState,
    place: &'a Place,
    secrets: &'a Secrets,
}

impl Roll for Live<'_> {
    #[cfg_attr(test, mutants::skip)]
    async fn pull(&self) -> Result<()> {
        self.place.pull(self.secrets).await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn up(&self) -> Result<()> {
        self.place.up(self.secrets).await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn ready(&self) -> Result<()> {
        self.place.wait_ready().await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn migrate(&self) -> Result<JobOutput> {
        self.place.job("migrate", &["migrate"], BACKUP_LIMIT).await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn record(&self, image: &str) -> Result<()> {
        store::update(self.state, |engine| engine.image = Some(image.to_owned()))
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use omz_setup::hostnames::Entry;
    use serde_json::json;

    use std::future::{Future, ready};
    use std::sync::Mutex;

    use omz_core::{Error, Result};
    use omz_runtime::images;

    use super::{
        DEFAULT_UPSTREAM, Roll, ServiceKey, SiteConfig, backup_files, backup_ids, base_url,
        check_company, core, roll_to_pin, view_url,
    };
    use crate::model::ErpError;
    use crate::service::JobOutput;
    use crate::sso::Sso;
    use crate::store::{Company, Engine};

    /// The image v0.2.1 servers migrated their books on, before this release pinned [`PIN`].
    const OLD: &str = "ghcr.io/couplet-physical-ai/omz-erp:16.63.0-2";
    const PIN: &str = images::ERP;

    /// How the fake engine's migration ends.
    #[derive(Clone, Copy)]
    enum Migration {
        Succeeds,
        Fails,
    }

    /// An engine whose books were migrated on `image`, that records each step it is asked for.
    struct Fake {
        image: Mutex<Option<String>>,
        migration: Migration,
        steps: Mutex<Vec<String>>,
    }

    impl Fake {
        fn at(image: Option<&str>, migration: Migration) -> Self {
            Self {
                image: Mutex::new(image.map(str::to_owned)),
                migration,
                steps: Mutex::new(Vec::new()),
            }
        }

        fn did(&self, step: &str) -> impl Future<Output = Result<()>> {
            self.steps.lock().unwrap().push(step.to_owned());
            ready(Ok(()))
        }

        fn steps(&self) -> Vec<String> {
            self.steps.lock().unwrap().drain(..).collect()
        }

        fn image(&self) -> Option<String> {
            self.image.lock().unwrap().clone()
        }

        async fn start(&self) -> Result<bool> {
            let recorded = self.image();
            roll_to_pin(self, recorded.as_deref(), PIN).await
        }
    }

    impl Roll for Fake {
        fn pull(&self) -> impl Future<Output = Result<()>> {
            self.did("pull")
        }

        fn up(&self) -> impl Future<Output = Result<()>> {
            self.did("up")
        }

        fn ready(&self) -> impl Future<Output = Result<()>> {
            self.did("ready")
        }

        fn migrate(&self) -> impl Future<Output = Result<JobOutput>> {
            self.steps.lock().unwrap().push("migrate".to_owned());
            ready(Ok(JobOutput {
                success: matches!(self.migration, Migration::Succeeds),
                log: "migrated".to_owned(),
            }))
        }

        fn record(&self, image: &str) -> impl Future<Output = Result<()>> {
            *self.image.lock().unwrap() = Some(image.to_owned());
            self.did("record")
        }
    }

    #[tokio::test]
    async fn an_erp_on_the_old_image_rolls_to_the_pin_and_migrates_once() {
        let engine = Fake::at(Some(OLD), Migration::Succeeds);
        assert!(engine.start().await.unwrap());
        assert_eq!(engine.steps(), ["pull", "up", "ready", "migrate", "record"]);
        assert_eq!(engine.image().as_deref(), Some(PIN));
        // The next start finds the books on the pin: it applies the service and migrates nothing.
        assert!(!engine.start().await.unwrap());
        assert_eq!(engine.steps(), ["up"]);
    }

    #[tokio::test]
    async fn a_failed_migration_keeps_the_old_image_so_the_next_start_migrates_again() {
        let engine = Fake::at(Some(OLD), Migration::Fails);
        assert!(engine.start().await.is_err());
        assert_eq!(engine.steps(), ["pull", "up", "ready", "migrate"]);
        assert_eq!(engine.image().as_deref(), Some(OLD));
        assert!(engine.start().await.is_err());
        assert_eq!(engine.steps(), ["pull", "up", "ready", "migrate"]);
        // Books never recorded on an image are migrated too.
        let engine = Fake::at(None, Migration::Succeeds);
        assert!(engine.start().await.unwrap());
        assert_eq!(engine.steps(), ["pull", "up", "ready", "migrate", "record"]);
    }

    #[test]
    fn install_names_a_missing_company_name_and_keeps_erp_fields() {
        let company = |name: &str| Company {
            name: name.to_owned(),
            abbr: None,
            currency: None,
            country: None,
            timezone: None,
        };
        assert!(check_company(&company("Example Books")).is_ok());
        let missing = check_company(&company(" ")).unwrap_err().body().error;
        assert_eq!(missing.code, "erp_invalid");
        assert_eq!(
            missing.fields.get("company.name").map(String::as_str),
            Some("A company name is required")
        );
        let named = core(ErpError::field("qty", "is required"));
        assert!(matches!(&named, Error::Invalid { fields, .. } if fields.contains_key("qty")));
    }

    #[test]
    fn the_erp_is_called_at_its_upstream() {
        let mut engine = Engine::default();
        assert_eq!(base_url(&engine), format!("http://{DEFAULT_UPSTREAM}"));
        engine.upstream = Some("10.43.0.9:8580".to_owned());
        assert_eq!(base_url(&engine), "http://10.43.0.9:8580");
    }

    #[test]
    fn people_open_the_host_or_the_dedicated_port() {
        let entry = Entry {
            service: "erp".to_owned(),
            prefix: "erp".to_owned(),
            upstream: "127.0.0.1:8580".to_owned(),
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
        assert_eq!(
            backup_files(listing, "20261216_101500"),
            [
                "20261216_101500-erp_local-database.sql.gz",
                "20261216_101500-erp_local-files.tar"
            ]
        );
        assert_eq!(
            backup_files("20261216_101500-x/y\n", "20261216_101500"),
            Vec::<String>::new()
        );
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
        let config = SiteConfig {
            company: Some(&company),
            url: Some("https://erp.example.com"),
            sso: Some(&sso),
            hook: Some(("http://h", "k")),
            role_map: Some(&map),
        }
        .json(ServiceKey::Issue);
        assert_eq!(config["company"]["name"], "Example Works");
        assert_eq!(config["host_name"], "https://erp.example.com");
        assert_eq!(config["sso"]["client_id"], "omz-erp");
        assert_eq!(config["hooks"], json!({"url": "http://h", "secret": "k"}));
        assert_eq!(config["role_map"], map);
        assert_eq!(config["issue_service_key"], true);
        let bare = SiteConfig::default().json(ServiceKey::Keep);
        assert!(bare["company"].is_null() && bare["sso"].is_null() && bare["hooks"].is_null());
        assert_eq!(bare["issue_service_key"], false);
    }
}
