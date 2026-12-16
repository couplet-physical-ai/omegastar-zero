//! Shared foundation of every Omegastar Zero crate.
//! It holds configuration, application state, the database pool and the migration runner.
//! It also holds the error type, the request actor, pagination, the audit log, settings and the module contract.

pub mod acme;
pub mod actor;
pub mod audit;
pub mod auth;
pub mod config;
pub mod crypto;
pub mod db;
pub mod error;
pub mod ids;
pub mod module;
pub mod page;
pub mod person;
pub mod settings;
pub mod state;

pub use actor::Actor;
pub use auth::{AuthFuture, Authenticator};
pub use config::Config;
pub use db::{Db, run_migrations};
pub use error::{Error, Result};
pub use module::{ModuleSpec, ModuleState};
pub use page::{ListQuery, Page};
pub use person::PersonRef;
pub use state::{AppState, Mode, WeakAppState};

use sqlx::migrate::Migrator;

/// Core's own migrations, versions 1000 to 1999.
pub static MIGRATOR: Migrator = sqlx::migrate!("./migrations");
