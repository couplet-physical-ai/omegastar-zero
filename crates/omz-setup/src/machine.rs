//! The setup state machine: step statuses, their persistence, and change notifications.

use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omz_core::{AppState, Mode, settings};
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, watch};
use tracing::{info, warn};

use crate::database::Dsn;
use crate::domain::{self, Apply, Wanted};
use crate::files::{read_text, write_private};
use crate::hostnames::{self, Entry, HostCert, HostnameView, Registry};
use crate::serverfile::Secrets;
use crate::services::{Public, ServiceEnv};
use crate::state::{SetupState, Status, Step, StepId};
use crate::tls::{CertStatus, ServerTls};
use crate::{SetupError, pairing};

/// Settings key of the saved setup state once the database exists.
pub(crate) const STATE_KEY: &str = "setup.state";
const STATE_FILE: &str = "setup.json";

/// What survives a restart: step statuses and the domain given.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Saved {
    pub(crate) steps: Vec<Step>,
    #[serde(default)]
    pub(crate) domain: Option<String>,
}

impl Saved {
    /// Every step once, in order. Steps cut short by a restart run again, as do failed background steps.
    pub(crate) fn normalized(self, database: Database) -> Self {
        let steps = StepId::ALL
            .iter()
            .map(|id| {
                let mut step = self
                    .steps
                    .iter()
                    .find(|step| step.id == *id)
                    .cloned()
                    .unwrap_or_else(|| Step::new(*id));
                id.label().clone_into(&mut step.label);
                let interrupted = step.status == Status::Running;
                let retried = step.status == Status::Failed
                    && matches!(
                        id,
                        StepId::Images
                            | StepId::Keycloak
                            | StepId::Vaultwarden
                            | StepId::Zulip
                            | StepId::Identity
                            | StepId::Passwords
                            | StepId::Chat
                            | StepId::Domain
                    );
                let lost_database = *id == StepId::Database && database == Database::Missing;
                if interrupted || retried || lost_database {
                    step.status = Status::Pending;
                }
                step
            })
            .collect();
        Self {
            steps,
            domain: self.domain,
        }
    }

    fn step_mut(&mut self, id: StepId) -> Option<&mut Step> {
        self.steps.iter_mut().find(|step| step.id == id)
    }
}

/// Whether the server has its database, which a done database step needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Database {
    Attached,
    Missing,
}

/// The running setup: shared by the driver task and the HTTP handlers.
#[derive(Debug, Clone)]
pub struct Setup {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    app: AppState,
    config_path: PathBuf,
    address: IpAddr,
    hosts: Vec<IpAddr>,
    pairing_code: String,
    tls: ServerTls,
    saved: Mutex<Saved>,
    hostnames: Registry,
    apply: Apply,
    /// Whether setup turns Meetings on with the domain; on unless the domain step said otherwise.
    meetings: Mutex<Option<bool>>,
    dsn: Mutex<Option<Dsn>>,
    changes: watch::Sender<SetupState>,
    domain: watch::Sender<Option<String>>,
    wake: Notify,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Parts of [`Setup`] fixed at start.
#[derive(Debug)]
pub(crate) struct Parts {
    pub(crate) app: AppState,
    pub(crate) config_path: PathBuf,
    pub(crate) address: IpAddr,
    /// Every address of the server, the public one first.
    pub(crate) hosts: Vec<IpAddr>,
    pub(crate) pairing_code: String,
    pub(crate) tls: ServerTls,
    pub(crate) saved: Saved,
}

impl Setup {
    pub(crate) fn new(parts: Parts) -> Self {
        let dsn = parts
            .app
            .config()
            .database_url
            .as_ref()
            .and_then(|url| Dsn::parse(url.expose()).ok());
        let domain = parts
            .saved
            .domain
            .clone()
            .or_else(|| parts.app.config().domain.clone());
        let state = SetupState::from_steps(parts.saved.steps.clone());
        Self {
            inner: Arc::new(Inner {
                app: parts.app,
                config_path: parts.config_path,
                address: parts.address,
                hosts: parts.hosts,
                pairing_code: parts.pairing_code,
                tls: parts.tls,
                saved: Mutex::new(parts.saved),
                hostnames: Registry::default(),
                apply: Apply::default(),
                meetings: Mutex::new(None),
                dsn: Mutex::new(dsn),
                changes: watch::channel(state).0,
                domain: watch::channel(domain).0,
                wake: Notify::new(),
            }),
        }
    }

    pub fn app(&self) -> &AppState {
        &self.inner.app
    }

    pub(crate) fn config_path(&self) -> &Path {
        &self.inner.config_path
    }

    pub fn pairing_code(&self) -> &str {
        &self.inner.pairing_code
    }

    pub(crate) fn tls(&self) -> &ServerTls {
        &self.inner.tls
    }

    /// The progress object, without the pairing code.
    pub fn state(&self) -> SetupState {
        self.inner.changes.borrow().clone()
    }

    /// The progress object with the pairing code, for callers holding the setup token.
    pub fn state_with_code(&self) -> SetupState {
        SetupState {
            pairing_code: Some(self.inner.pairing_code.clone()),
            ..self.state()
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<SetupState> {
        self.inner.changes.subscribe()
    }

    /// The domain once one is chosen; the server listens on 443 from then on.
    pub fn domain(&self) -> watch::Receiver<Option<String>> {
        self.inner.domain.subscribe()
    }

    /// The domain the server answers to now.
    pub fn current_domain(&self) -> Option<String> {
        self.inner.domain.borrow().clone()
    }

    /// The server's main address: the public IP when it was found.
    pub fn address(&self) -> IpAddr {
        self.inner.address
    }

    /// Every address of the server, the public one first.
    pub(crate) fn hosts(&self) -> &[IpAddr] {
        &self.inner.hosts
    }

    /// Sets or clears the domain after setup: the saved state, the certificates and the 443 listener follow.
    pub(crate) async fn change_domain(&self, domain: Option<String>) {
        self.update(|saved| saved.domain.clone_from(&domain));
        self.save().await;
        self.tls().resolver().set_domain(domain.clone());
        self.inner.domain.send_replace(domain);
    }

    /// What the setup domain step said about Meetings.
    pub(crate) fn want_meetings(&self, meetings: Option<bool>) {
        *lock(&self.inner.meetings) = meetings;
    }

    pub(crate) fn apply(&self) -> &Apply {
        &self.inner.apply
    }

    /// The service hosts that routing reads.
    pub fn hostnames(&self) -> &Registry {
        &self.inner.hostnames
    }

    /// Routes and certificates follow a changed registry.
    pub(crate) fn set_hostnames(&self, entries: Vec<Entry>) {
        let prefixes = entries.iter().map(|entry| entry.prefix.clone()).collect();
        self.inner.hostnames.replace(entries);
        self.tls().resolver().set_prefixes(prefixes);
    }

    pub(crate) fn hostname_view(&self, entry: &Entry) -> HostnameView {
        let domain = self.current_domain();
        let resolver = self.tls().resolver();
        hostnames::view(entry, domain.as_deref(), self.address(), |name| {
            let state = resolver.name_cert(name);
            HostCert {
                status: state.status,
                not_after: state
                    .certificate
                    .filter(|_| state.status != CertStatus::Issuing)
                    .map(|info| info.not_after.to_rfc3339()),
            }
        })
    }

    pub(crate) fn hostname_views(&self) -> Vec<HostnameView> {
        self.hostnames()
            .entries()
            .iter()
            .map(|entry| self.hostname_view(entry))
            .collect()
    }

    pub(crate) fn chosen_domain(&self) -> Option<String> {
        lock(&self.inner.saved).domain.clone()
    }

    pub(crate) fn public(&self) -> Public {
        let domain = self.inner.domain.borrow().clone();
        Public::new(
            domain.as_deref(),
            self.inner.address,
            self.app().config().listen.port(),
        )
    }

    pub(crate) fn set_dsn(&self, dsn: Dsn) {
        *lock(&self.inner.dsn) = Some(dsn);
    }

    /// What the containers are configured with; fails before the database is known.
    pub(crate) fn service_env(&self) -> Result<ServiceEnv, SetupError> {
        let config = self.app().config();
        let missing = |what: &'static str| SetupError::Invalid {
            code: "setup_incomplete",
            message: format!("{what} is not configured yet"),
        };
        Ok(ServiceEnv {
            dsn: lock(&self.inner.dsn)
                .clone()
                .ok_or(missing("the database"))?,
            secrets: Secrets::load_or_create(&config.data_dir)?,
            keycloak_admin: config
                .keycloak
                .admin_password
                .clone()
                .ok_or(missing("keycloak.admin_password"))?,
            vault_token: config
                .vault
                .admin_password
                .clone()
                .ok_or(missing("vault.admin_password"))?,
            public: self.public(),
            push: Vec::new(),
        })
    }

    fn update(&self, change: impl FnOnce(&mut Saved)) {
        let steps = {
            let mut saved = lock(&self.inner.saved);
            change(&mut saved);
            saved.steps.clone()
        };
        let state = SetupState::from_steps(steps);
        self.inner.changes.send_if_modified(|current| {
            let changed = *current != state;
            *current = state;
            changed
        });
    }

    /// Marks `id` running when its status allows `allowed`; false means another run owns it or it is done.
    pub(crate) fn begin(&self, id: StepId, allowed: Start) -> bool {
        let mut started = false;
        self.update(|saved| {
            if let Some(step) = saved.step_mut(id)
                && (step.status == Status::Pending
                    || (allowed == Start::PendingOrFailed && step.status == Status::Failed))
            {
                step.status = Status::Running;
                step.progress = 0;
                step.detail = String::new();
                started = true;
            }
        });
        started
    }

    pub(crate) fn progress(&self, id: StepId, progress: u8, detail: &str) {
        self.update(|saved| {
            if let Some(step) = saved.step_mut(id) {
                step.progress = progress.min(100);
                detail.clone_into(&mut step.detail);
            }
        });
    }

    /// Ends a step with its outcome (the detail, or the failure), saves the state and wakes the driver.
    pub(crate) async fn settle(&self, id: StepId, outcome: Result<&str, &SetupError>) {
        self.update(|saved| {
            if let Some(step) = saved.step_mut(id) {
                match outcome {
                    Ok(detail) => {
                        step.status = Status::Done;
                        step.progress = 100;
                        detail.clone_into(&mut step.detail);
                    }
                    Err(error) => {
                        step.status = Status::Failed;
                        step.detail = error.advised();
                    }
                }
            }
        });
        log_outcome(id, outcome);
        self.save().await;
        self.wake();
    }

    /// Puts a failed step back to pending so it runs again.
    pub(crate) fn reset(&self, id: StepId) -> bool {
        let mut reset = false;
        self.update(|saved| {
            if let Some(step) = saved.step_mut(id)
                && step.status == Status::Failed
            {
                step.status = Status::Pending;
                reset = true;
            }
        });
        reset
    }

    pub(crate) async fn choose_domain(&self, domain: String) {
        self.update(|saved| {
            saved.domain = Some(domain);
            if let Some(step) = saved.step_mut(StepId::Domain) {
                step.status = Status::Pending;
                step.detail = String::new();
            }
        });
        self.save().await;
        self.wake();
    }

    pub(crate) fn announce_domain(&self, domain: &str) {
        self.inner.domain.send_replace(Some(domain.to_owned()));
    }

    #[cfg_attr(test, mutants::skip)]
    pub(crate) fn wake(&self) {
        self.inner.wake.notify_one();
    }

    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn woken(&self) {
        self.inner.wake.notified().await;
    }

    /// Writes `setup.json`, and the `setup.state` setting once the database exists.
    pub(crate) async fn save(&self) {
        let saved = lock(&self.inner.saved).clone();
        let file = self.app().config().data_dir.join(STATE_FILE);
        let in_file = save_file(&file, &saved);
        let in_db = match self.app().db() {
            Ok(db) => settings::set(db.pool(), STATE_KEY, &saved)
                .await
                .map_err(SetupError::from),
            Err(_not_ready) => Ok(()),
        };
        for error in [in_file.err(), in_db.err()].into_iter().flatten() {
            warn!(error = %error.chain(), "cannot save the setup state");
        }
    }

    /// Marks setup complete: ready mode, and the pairing code file removed since its token no longer works.
    pub(crate) async fn complete(&self) -> Result<(), SetupError> {
        settings::set(self.app().db()?.pool(), settings::SETUP_COMPLETE, &true).await?;
        self.app().set_mode(Mode::Ready);
        if self.current_domain().is_some() {
            let meetings = *lock(&self.inner.meetings);
            domain::switch_services(self, Wanted::meetings(meetings, Some(true)));
        }
        let file = pairing::path(&self.app().config().data_dir);
        if let Err(error) = fs::remove_file(&file) {
            warn!(%error, path = %file.display(), "cannot remove the pairing code file");
        }
        Ok(())
    }
}

#[cfg_attr(test, mutants::skip)]
fn log_outcome(id: StepId, outcome: Result<&str, &SetupError>) {
    let failure = outcome.err().map(SetupError::chain);
    info!(step = ?id, detail = outcome.ok(), error = failure, "setup step finished");
}

fn save_file(file: &Path, saved: &Saved) -> Result<(), SetupError> {
    let json = serde_json::to_vec_pretty(saved).map_err(|source| SetupError::Json {
        path: file.to_owned(),
        source,
    })?;
    write_private(file, &json)
}

/// Which statuses a step may start from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Start {
    /// Background steps: a failure waits for `POST /api/setup/retry`.
    Pending,
    /// Steps a person starts by sending input, again after a failure.
    PendingOrFailed,
}

/// The saved state: from the database when it has one, else from `setup.json`, else fresh.
pub(crate) async fn load(app: &AppState) -> Saved {
    let from_db = match app.db() {
        Ok(db) => settings::get::<Saved>(db.pool(), STATE_KEY)
            .await
            .inspect_err(|error| warn!(%error, "cannot read the saved setup state"))
            .ok()
            .flatten(),
        Err(_not_ready) => None,
    };
    let saved = from_db.or_else(|| {
        let file = app.config().data_dir.join(STATE_FILE);
        read_text(&file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
    });
    let database = if app.db().is_ok() {
        Database::Attached
    } else {
        Database::Missing
    };
    saved.unwrap_or_default().normalized(database)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use omz_core::Mode;
    use omz_core::config::Secret;
    use omz_core::settings;

    use super::{Database, STATE_KEY, Saved, Start, load};
    use crate::SetupError;
    use crate::database::Dsn;
    use crate::pairing;
    use crate::state::{Status, Step, StepId};
    use crate::testing::{CODE, config, fixture, fixture_with, fixture_with_db, steps};

    fn with(id: StepId, status: Status) -> Step {
        Step {
            status,
            label: "old label".into(),
            ..Step::new(id)
        }
    }

    #[test]
    fn restarts_rerun_interrupted_and_failed_background_steps() {
        let mut saved = Saved {
            steps: vec![
                with(StepId::Admin, Status::Failed),
                with(StepId::Images, Status::Running),
                with(StepId::Database, Status::Done),
                with(StepId::Sso, Status::Failed),
                with(StepId::Keycloak, Status::Done),
            ],
            domain: Some("work.example.com".into()),
        };
        for id in [
            StepId::Vaultwarden,
            StepId::Zulip,
            StepId::Identity,
            StepId::Passwords,
            StepId::Chat,
            StepId::Domain,
        ] {
            saved.steps.push(with(id, Status::Failed));
        }
        let normal = saved.clone().normalized(Database::Attached);
        let ids: Vec<StepId> = normal.steps.iter().map(|step| step.id).collect();
        assert_eq!(ids, StepId::ALL);
        assert!(
            normal
                .steps
                .iter()
                .all(|step| step.label == step.id.label())
        );
        let status: Vec<Status> = normal.steps.iter().map(|step| step.status).collect();
        let expected = [
            Status::Pending,
            Status::Done,
            Status::Done,
            Status::Pending,
            Status::Pending,
            Status::Pending,
            Status::Pending,
            Status::Pending,
            Status::Pending,
            Status::Failed,
            Status::Failed,
        ];
        assert_eq!(status, expected);
        assert_eq!(normal.domain.as_deref(), Some("work.example.com"));

        let lost = saved.normalized(Database::Missing);
        assert_eq!(lost.steps[1].status, Status::Pending);
        assert_eq!(lost.steps[2].status, Status::Done);
        assert_eq!(
            Saved::default().normalized(Database::Missing).steps.len(),
            StepId::ALL.len()
        );
    }

    #[tokio::test]
    async fn steps_begin_only_from_the_allowed_statuses() {
        let fx = fixture(&[StepId::Images]);
        let setup = &fx.setup;
        assert!(!setup.begin(StepId::Images, Start::PendingOrFailed));
        setup.progress(StepId::Database, 7, "old");
        assert!(setup.begin(StepId::Database, Start::Pending));
        let step = setup.state().step(StepId::Database).cloned().unwrap();
        assert_eq!(
            (step.status, step.progress, step.detail.as_str()),
            (Status::Running, 0, "")
        );
        assert!(!setup.begin(StepId::Database, Start::PendingOrFailed));

        setup
            .settle(StepId::Database, Err(&SetupError::NotRoot))
            .await;
        assert!(!setup.begin(StepId::Database, Start::Pending));
        assert!(setup.begin(StepId::Database, Start::PendingOrFailed));
    }

    #[tokio::test]
    async fn progress_and_outcomes_are_published_and_saved() {
        let fx = fixture(&[]);
        let setup = &fx.setup;
        let mut changes = setup.subscribe();
        setup.progress(StepId::Images, 250, "redis 1 of 2 MB");
        assert!(changes.has_changed().unwrap());
        let step = changes
            .borrow_and_update()
            .step(StepId::Images)
            .cloned()
            .unwrap();
        assert_eq!(
            (step.progress, step.detail.as_str()),
            (100, "redis 1 of 2 MB")
        );
        setup.progress(StepId::Images, 100, "redis 1 of 2 MB");
        assert!(!changes.has_changed().unwrap());

        setup.settle(StepId::Images, Ok("2 images")).await;
        let step = setup.state().step(StepId::Images).cloned().unwrap();
        assert_eq!(
            (step.status, step.progress, step.detail.as_str()),
            (Status::Done, 100, "2 images")
        );
        setup
            .settle(StepId::Database, Err(&SetupError::NotRoot))
            .await;
        let failed = setup.state().step(StepId::Database).cloned().unwrap();
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(failed.detail, SetupError::NotRoot.chain());

        let file: Saved =
            serde_json::from_str(&fs::read_to_string(fx.dir.path().join("setup.json")).unwrap())
                .unwrap();
        assert_eq!(file.steps, setup.state().steps);
        assert_eq!(setup.state().pairing_code, None);
        assert_eq!(setup.state_with_code().pairing_code.as_deref(), Some(CODE));
    }

    #[tokio::test]
    async fn only_failed_steps_reset() {
        let fx = fixture(&[StepId::Images]);
        assert!(!fx.setup.reset(StepId::Images));
        assert!(!fx.setup.reset(StepId::Database));
        fx.setup
            .settle(StepId::Database, Err(&SetupError::NotRoot))
            .await;
        assert!(fx.setup.reset(StepId::Database));
        assert_eq!(fx.setup.state().status(StepId::Database), Status::Pending);
    }

    #[tokio::test]
    async fn a_chosen_domain_reopens_its_step_and_moves_the_public_urls() {
        let fx = fixture(&[StepId::Domain]);
        let setup = &fx.setup;
        assert_eq!(setup.public().host, "203.0.113.7:7443");
        setup.choose_domain("work.example.com".into()).await;
        assert_eq!(setup.chosen_domain().as_deref(), Some("work.example.com"));
        let step = setup.state().step(StepId::Domain).cloned().unwrap();
        assert_eq!((step.status, step.detail.as_str()), (Status::Pending, ""));
        assert_eq!(setup.public().host, "203.0.113.7:7443");
        let mut domain = setup.domain();
        setup.announce_domain("work.example.com");
        assert_eq!(
            domain.borrow_and_update().as_deref(),
            Some("work.example.com")
        );
        assert_eq!(setup.public().host, "work.example.com");
        let file = fs::read_to_string(fx.dir.path().join("setup.json")).unwrap();
        assert!(file.contains("work.example.com"), "{file}");
    }

    #[test]
    fn the_saved_or_configured_domain_is_used_from_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let mut configured = config(&dir);
        configured.domain = Some("config.example.com".into());
        let saved = Saved {
            steps: steps(&[]),
            domain: None,
        };
        let fx = fixture_with(saved, configured.clone(), dir);
        assert_eq!(fx.setup.public().host, "config.example.com");

        let dir = tempfile::tempdir().unwrap();
        let saved = Saved {
            steps: steps(&[]),
            domain: Some("saved.example.com".into()),
        };
        let fx = fixture_with(saved, configured, dir);
        assert_eq!(fx.setup.public().host, "saved.example.com");
    }

    #[test]
    fn service_settings_need_the_database_and_the_admin_secrets() {
        let fx = fixture(&[]);
        let missing = fx.setup.service_env().unwrap_err();
        assert!(
            missing.chain().contains("the database"),
            "{}",
            missing.chain()
        );
        fx.setup
            .set_dsn(Dsn::parse("postgres://u:p@db.example.com/omz").unwrap());
        let env = fx.setup.service_env().unwrap();
        assert_eq!(env.keycloak_admin.expose(), "kcpw");
        assert_eq!(env.vault_token.expose(), "vwtoken");
        assert_eq!(env.dsn.url, "postgres://u:p@db.example.com/omz");

        let dir = tempfile::tempdir().unwrap();
        let mut configured = config(&dir);
        configured.database_url = Some(Secret::new("postgres://u:p@db.example.com/omz"));
        configured.vault.admin_password = None;
        let fx = fixture_with(
            Saved {
                steps: steps(&[]),
                domain: None,
            },
            configured.clone(),
            dir,
        );
        let missing = fx.setup.service_env().unwrap_err();
        assert!(
            missing.chain().contains("vault.admin_password"),
            "{}",
            missing.chain()
        );

        let dir = tempfile::tempdir().unwrap();
        configured.vault.admin_password = Some(Secret::new("v"));
        configured.keycloak.admin_password = None;
        configured.data_dir = dir.path().to_owned();
        let fx = fixture_with(
            Saved {
                steps: steps(&[]),
                domain: None,
            },
            configured,
            dir,
        );
        let missing = fx.setup.service_env().unwrap_err();
        assert!(
            missing.chain().contains("keycloak.admin_password"),
            "{}",
            missing.chain()
        );
    }

    #[tokio::test]
    async fn state_loads_from_the_file_before_the_database() {
        let fx = fixture(&[]);
        assert_eq!(load(fx.setup.app()).await.steps, steps(&[]));
        fx.setup.settle(StepId::Images, Ok("done")).await;
        fx.setup.settle(StepId::Database, Ok("done")).await;
        let loaded = load(fx.setup.app()).await;
        assert_eq!(loaded.steps[0].status, Status::Done);
        assert_eq!(
            loaded.steps[1].status,
            Status::Pending,
            "no database attached"
        );
        fs::write(fx.dir.path().join("setup.json"), "garbage").unwrap();
        assert_eq!(load(fx.setup.app()).await.steps, steps(&[]));
    }

    #[tokio::test]
    async fn with_a_database_the_state_lives_in_settings_and_completion_ends_setup() {
        let Some((fx, _dsn)) = fixture_with_db(&[StepId::Images]).await else {
            return;
        };
        let setup = &fx.setup;
        setup.settle(StepId::Database, Ok("PostgreSQL")).await;
        let pool = setup.app().db().unwrap().pool();
        let stored: Saved = settings::get(pool, STATE_KEY).await.unwrap().unwrap();
        assert_eq!(stored.steps[1].status, Status::Done);
        fs::remove_file(fx.dir.path().join("setup.json")).unwrap();
        assert_eq!(load(setup.app()).await.steps[1].status, Status::Done);

        let code = pairing::path(fx.dir.path());
        fs::write(&code, "OMZ1-x").unwrap();
        assert_eq!(setup.app().mode(), Mode::Setup);
        setup.complete().await.unwrap();
        assert_eq!(setup.app().mode(), Mode::Ready);
        assert!(!code.exists());
        let complete: Option<bool> = settings::get(pool, settings::SETUP_COMPLETE).await.unwrap();
        assert_eq!(complete, Some(true));
    }

    #[tokio::test]
    async fn completion_needs_the_database() {
        let fx = fixture(&[]);
        assert!(fx.setup.complete().await.is_err());
        assert_eq!(fx.setup.app().mode(), Mode::Setup);
    }
}
