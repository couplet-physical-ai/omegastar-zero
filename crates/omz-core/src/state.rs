use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError, Weak};
use std::time::Duration;
use std::{fmt, iter};

use serde::Serialize;
use sqlx::migrate::Migrator;

use crate::crypto::install_crypto_provider;
use crate::module::{self, Module, ModuleSpec};
use uuid::Uuid;

use crate::actor::{Membership, MembershipLookup};
use crate::{Authenticator, Config, Db, Error, MIGRATOR, Result, run_migrations, settings};

/// `setup` until the first admin exists, `ready` after.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Setup,
    Ready,
}

/// Shared state of the running server, cheap to clone into every handler.
#[derive(Debug, Clone)]
pub struct AppState {
    inner: Arc<Inner>,
}

/// A handle on an [`AppState`] that does not keep it alive ([`AppState::downgrade`]).
#[derive(Debug, Clone)]
pub struct WeakAppState(Weak<Inner>);

impl WeakAppState {
    /// The state, while something else still holds it.
    pub fn upgrade(&self) -> Option<AppState> {
        self.0.upgrade().map(|inner| AppState { inner })
    }
}

#[derive(Debug)]
struct Inner {
    config: Config,
    db: OnceLock<Db>,
    http: reqwest::Client,
    modules: Vec<Module>,
    authenticator: Authenticator,
    membership: OnceLock<MembershipLookup>,
    ready: AtomicBool,
    extensions: Extensions,
}

/// One value per type that a module keeps for the life of the state ([`AppState::extension`]).
#[derive(Default)]
struct Extensions(Mutex<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>);

impl fmt::Debug for Extensions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let held = self.0.lock().unwrap_or_else(PoisonError::into_inner).len();
        f.debug_struct("Extensions").field("held", &held).finish()
    }
}

impl AppState {
    /// Starts in [`Mode::Setup`] with no database and every module in its default state.
    pub fn new(
        config: Config,
        specs: Vec<ModuleSpec>,
        authenticator: Authenticator,
    ) -> Result<Self> {
        install_crypto_provider();
        let http = reqwest::Client::builder()
            .user_agent(concat!("omegastar-zero/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(Error::HttpClient)?;
        Ok(Self {
            inner: Arc::new(Inner {
                config,
                db: OnceLock::new(),
                http,
                modules: specs.into_iter().map(Module::new).collect(),
                authenticator,
                membership: OnceLock::new(),
                ready: AtomicBool::new(false),
                extensions: Extensions::default(),
            }),
        })
    }

    pub fn config(&self) -> &Config {
        &self.inner.config
    }

    /// The database, or [`Error::NotReady`] until setup has connected one.
    pub fn db(&self) -> Result<&Db> {
        self.inner.db.get().ok_or(Error::NotReady)
    }

    /// Connects the server to its database: runs the migrations of core and of every module,
    /// loads the stored module states, and enters ready mode when setup has completed before.
    /// A second call is a `database_already_set` conflict.
    pub async fn attach_db(&self, db: Db) -> Result<()> {
        let migrators: Vec<&Migrator> = iter::once(&MIGRATOR)
            .chain(self.modules().iter().filter_map(|m| m.spec().migrator))
            .collect();
        run_migrations(&db, &migrators).await?;
        let complete = settings::get::<bool>(db.pool(), settings::SETUP_COMPLETE).await?;
        self.set_db(db)?;
        module::sync_states(self).await?;
        if complete == Some(true) {
            self.set_mode(Mode::Ready);
        }
        Ok(())
    }

    fn set_db(&self, db: Db) -> Result<()> {
        if self.inner.db.set(db).is_ok() {
            Ok(())
        } else {
            Err(Error::Conflict {
                code: "database_already_set",
                message: "the database is already configured".to_owned(),
            })
        }
    }

    /// Client for calls to bundled services and the outside world.
    pub fn http(&self) -> &reqwest::Client {
        &self.inner.http
    }

    pub fn modules(&self) -> &[Module] {
        &self.inner.modules
    }

    pub fn module(&self, id: &str) -> Option<&Module> {
        self.modules().iter().find(|module| module.spec().id == id)
    }

    pub fn authenticator(&self) -> Authenticator {
        self.inner.authenticator
    }

    /// A handle for values the state itself holds, so they never keep it alive.
    pub fn downgrade(&self) -> WeakAppState {
        WeakAppState(Arc::downgrade(&self.inner))
    }

    /// The state's one value of type `T`, made by `init` on first use; every clone of the state shares it.
    /// A module keeps what its routes and background tasks share here. `init` must not call `extension`.
    pub fn extension<T: Any + Send + Sync>(&self, init: impl FnOnce() -> T) -> Arc<T> {
        let mut held = self
            .inner
            .extensions
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let found = held
            .get(&TypeId::of::<T>())
            .and_then(|value| Arc::clone(value).downcast::<T>().ok());
        if let Some(value) = found {
            return value;
        }
        let value = Arc::new(init());
        let erased: Arc<dyn Any + Send + Sync> = Arc::<T>::clone(&value);
        held.insert(TypeId::of::<T>(), erased);
        value
    }

    /// Installs how [`AppState::membership`] finds people. A second call is a `membership_already_set` conflict.
    pub fn set_membership(&self, lookup: MembershipLookup) -> Result<()> {
        if self.inner.membership.set(lookup).is_ok() {
            Ok(())
        } else {
            Err(Error::Conflict {
                code: "membership_already_set",
                message: "the membership lookup is already installed".to_owned(),
            })
        }
    }

    /// The email and groups of `person`; empty when no lookup is installed.
    pub async fn membership(&self, person: Uuid) -> Result<Membership> {
        match self.inner.membership.get() {
            Some(lookup) => lookup(self, person).await,
            None => Ok(Membership::default()),
        }
    }

    pub fn mode(&self) -> Mode {
        if self.inner.ready.load(Ordering::Relaxed) {
            Mode::Ready
        } else {
            Mode::Setup
        }
    }

    pub fn set_mode(&self, mode: Mode) {
        self.inner
            .ready
            .store(mode == Mode::Ready, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use std::future::ready;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::thread;

    use axum::Router;
    use uuid::Uuid;

    use super::{AppState, Mode};
    use crate::actor::{Membership, MembershipFuture};
    use crate::auth::setup_authenticator;
    use crate::module::{ModuleSpec, ModuleState};
    use crate::{Config, Error};
    use utoipa::openapi::OpenApi;

    fn spec(id: &'static str, default: ModuleState) -> ModuleSpec {
        ModuleSpec {
            id,
            name: id,
            default_enabled: default.is_enabled(),
            migrator: None,
            routes: |_| Router::new(),
            openapi: OpenApi::default,
        }
    }

    fn state() -> AppState {
        let config = Config {
            domain: Some("work.example.com".into()),
            ..Config::default()
        };
        let specs = vec![
            spec("people", ModuleState::Enabled),
            spec("docs", ModuleState::Disabled),
        ];
        AppState::new(config, specs, setup_authenticator).unwrap()
    }

    #[test]
    fn a_weak_handle_finds_the_state_only_while_it_lives() {
        let state = state();
        let weak = state.downgrade();
        let found = weak.upgrade().unwrap();
        assert!(Arc::ptr_eq(
            &found.extension(|| 7_u8),
            &state.extension(|| 8_u8)
        ));
        drop((found, state));
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn starts_in_setup_mode_without_a_database() {
        let state = state();
        assert_eq!(state.mode(), Mode::Setup);
        assert!(matches!(state.db(), Err(Error::NotReady)));
        assert_eq!(state.config().domain.as_deref(), Some("work.example.com"));
        state.set_mode(Mode::Ready);
        assert_eq!(state.mode(), Mode::Ready);
        state.set_mode(Mode::Setup);
        assert_eq!(state.mode(), Mode::Setup);
    }

    fn lookup(_state: &AppState, person: Uuid) -> MembershipFuture<'_> {
        Box::pin(ready(Ok(Membership {
            email: format!("{}@example.com", person.simple()),
            groups: vec!["/teams/ops".into()],
        })))
    }

    #[test]
    fn an_extension_is_made_once_per_type_and_shared_by_clones() {
        let state = state();
        let first = state.extension(|| String::from("hub"));
        #[expect(
            clippy::redundant_clone,
            reason = "the test needs a second handle on the same state"
        )]
        let again = state.clone().extension(|| String::from("other"));
        assert!(Arc::ptr_eq(&first, &again));
        assert_eq!(*again, "hub");
        assert_eq!(*state.extension(|| 7_u32), 7);
        assert_eq!(*state.extension(|| 8_u32), 7);
        assert_eq!(*state.extension(String::new), "hub");
        assert!(format!("{state:?}").contains("held: 2"));
        let fresh = AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap();
        assert_eq!(*fresh.extension(|| 9_u32), 9);
    }

    #[tokio::test]
    async fn membership_comes_from_the_installed_lookup_once() {
        let state = state();
        let person = Uuid::from_u128(7);
        assert_eq!(
            state.membership(person).await.unwrap(),
            Membership::default()
        );
        state.set_membership(lookup).unwrap();
        let found = state.membership(person).await.unwrap();
        assert_eq!(found.email, format!("{}@example.com", person.simple()));
        assert_eq!(found.groups, ["/teams/ops"]);
        assert!(matches!(
            state.set_membership(lookup),
            Err(Error::Conflict {
                code: "membership_already_set",
                ..
            })
        ));
    }

    #[test]
    fn modules_start_in_their_default_state() {
        let state = state();
        let ids: Vec<&str> = state.modules().iter().map(|m| m.spec().id).collect();
        assert_eq!(ids, ["people", "docs"]);
        assert_eq!(
            state.module("people").unwrap().state(),
            ModuleState::Enabled
        );
        assert_eq!(state.module("docs").unwrap().state(), ModuleState::Disabled);
        assert!(state.module("chat").is_none());
    }

    #[tokio::test]
    async fn outgoing_requests_name_the_product() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut head = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                head.push(line.to_ascii_lowercase());
            }
            let mut stream = reader.into_inner();
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n")
                .unwrap();
            head
        });
        let response = state()
            .http()
            .get(format!("http://{addr}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 204);
        let head = server.join().unwrap();
        let agent = format!(
            "user-agent: omegastar-zero/{}\r\n",
            env!("CARGO_PKG_VERSION")
        );
        assert!(head.contains(&agent), "{head:?}");
    }
}
