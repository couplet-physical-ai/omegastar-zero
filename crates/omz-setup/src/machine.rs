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
use crate::files::{read_text, write_private};
use crate::serverfile::Secrets;
use crate::services::{Public, ServiceEnv};
use crate::state::{SetupState, Status, Step, StepId};
use crate::tls::ServerTls;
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
    pairing_code: String,
    tls: ServerTls,
    saved: Mutex<Saved>,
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
                pairing_code: parts.pairing_code,
                tls: parts.tls,
                saved: Mutex::new(parts.saved),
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
                        step.detail = error.chain();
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
