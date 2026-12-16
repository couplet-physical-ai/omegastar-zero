//! The ERP as an engine of the `services.*` admin operations.
//! `services.logs` reads the backend's log, and `services.backup` and `services.restore` keep the books
//! (MariaDB) and their files as one archive.

use std::path::Path;

use omz_core::AppState;
use omz_services::engines::{Engine, EngineFuture, OwnBackup};

use crate::ID;
use crate::engine::{self, Switch};
use crate::service::Place;

/// The ERP, registered with the `services.*` operations at start.
#[derive(Debug)]
pub(crate) struct Erp;

pub(crate) static ERP: Erp = Erp;

impl Engine for Erp {
    fn id(&self) -> &'static str {
        ID
    }

    #[cfg_attr(test, mutants::skip)]
    fn stop<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(async move { engine::set_enabled(state, Switch::Off).await.map(drop) })
    }

    #[cfg_attr(test, mutants::skip)]
    fn start<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(async move { engine::set_enabled(state, Switch::On).await.map(drop) })
    }

    #[cfg_attr(test, mutants::skip)]
    fn logs<'a>(&'a self, state: &'a AppState, lines: u32) -> EngineFuture<'a, String> {
        Box::pin(async move { Ok(Place::new(state.config()).logs("backend", lines).await) })
    }

    fn own_backup(&self) -> Option<&dyn OwnBackup> {
        Some(self)
    }
}

impl OwnBackup for Erp {
    #[cfg_attr(test, mutants::skip)]
    fn backup<'a>(&'a self, state: &'a AppState, file: &'a Path) -> EngineFuture<'a, ()> {
        Box::pin(engine::archive(state, file))
    }

    #[cfg_attr(test, mutants::skip)]
    fn restore<'a>(&'a self, state: &'a AppState, file: &'a Path) -> EngineFuture<'a, ()> {
        Box::pin(engine::restore(state, file))
    }
}

#[cfg(test)]
mod tests {
    use omz_services::engines::{find, register};

    use super::ERP;

    #[test]
    fn the_erp_backs_up_its_own_data_under_its_module_id() {
        register(&ERP);
        let found = find("erp").unwrap();
        assert_eq!(found.id(), "erp");
        assert!(found.own_backup().is_some());
    }
}
