//! ERP: purchase orders, bills, invoices, payments, approvals, suppliers, items and reports.
//! `ERPNext` keeps the books as a separate service; every call reaches it as the caller, with their own key.

mod admin;
mod api;
mod approvals;
mod backup;
mod crypto;
mod docs;
mod documents;
mod engine;
mod frappe;
mod hooks;
mod info;
mod keys;
mod links;
mod model;
mod parties;
mod reports;
mod service;
mod sso;
mod store;
mod writes;

use std::collections::BTreeMap;

use axum::Router;
use omz_core::{AppState, ModuleSpec};
use omz_identity::ModuleAccess;
use omz_services::engines;
use omz_setup::Setup;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDoc;

/// Migrations of this crate, versions 13000 to 13999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub(crate) const ID: &str = "erp";
pub(crate) const READ: &str = "erp:read";
pub(crate) const WRITE: &str = "erp:write";
pub(crate) const APPROVE: &str = "erp:approve";
pub(crate) const ADMIN: &str = "erp:admin";

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "ERP",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

/// Starts the ERP's background work: its permissions, an installed ERP's processes, and its address following
/// the server's domain.
#[cfg_attr(test, mutants::skip)]
pub fn start(state: &AppState, setup: &Setup) {
    engine::remember(setup);
    register();
    tokio::spawn(engine::boot(state.clone()));
}

/// Puts the ERP among the engines `services.backup` and `services.restore` know.
fn register() {
    engines::register(&backup::ERP);
}

/// The ERP's permissions beyond the three levels.
pub(crate) fn access() -> ModuleAccess {
    ModuleAccess {
        id: ID.to_owned(),
        permissions: BTreeMap::from([(
            APPROVE.to_owned(),
            "Act on approvals and cancel posted documents, as a purchase, sales and accounts manager"
                .to_owned(),
        )]),
        defaults: BTreeMap::new(),
    }
}

fn routes(state: AppState) -> Router {
    Router::new()
        .merge(info::routes())
        .merge(parties::routes())
        .merge(documents::routes())
        .merge(approvals::routes())
        .merge(reports::routes())
        .merge(links::routes())
        .merge(hooks::routes())
        .merge(admin::routes())
        .with_state(state)
}

fn openapi() -> OpenApiDoc {
    let mut doc = info::InfoApi::openapi();
    doc.merge(parties::PartiesApi::openapi());
    doc.merge(documents::DocumentsApi::openapi());
    doc.merge(approvals::ApprovalsApi::openapi());
    doc.merge(reports::ReportsApi::openapi());
    doc.merge(links::LinksApi::openapi());
    doc.merge(hooks::HooksApi::openapi());
    doc.merge(admin::AdminApi::openapi());
    doc
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use omz_core::AppState;

    use omz_services::engines;

    use super::{
        APPROVE, access, admin, approvals, documents, hooks, info, links, openapi, parties,
        register, reports, spec,
    };

    #[test]
    fn the_erp_backs_itself_up() {
        register();
        let Some(found) = engines::find("erp") else {
            panic!("the ERP is not registered");
        };
        assert_eq!(found.id(), "erp");
        assert!(found.own_backup().is_some());
    }

    #[test]
    fn the_module_declares_its_approve_permission() {
        let module = spec();
        assert_eq!(module.id, "erp");
        assert_eq!(module.name, "ERP");
        let declared = access();
        assert_eq!(declared.id, "erp");
        assert!(declared.permissions.contains_key(APPROVE));
        assert!(declared.defaults.is_empty());
    }

    #[test]
    fn every_route_fits_beside_the_others() {
        let all: Router<AppState> = Router::new()
            .merge(info::routes())
            .merge(parties::routes())
            .merge(documents::routes())
            .merge(approvals::routes())
            .merge(reports::routes())
            .merge(links::routes())
            .merge(hooks::routes())
            .merge(admin::routes());
        assert!(all.has_routes());
    }

    #[test]
    fn every_operation_has_a_stable_erp_id() {
        let doc = openapi();
        let mut ids: Vec<String> = doc
            .paths
            .paths
            .values()
            .flat_map(|item| {
                [&item.get, &item.post, &item.put, &item.patch, &item.delete]
                    .into_iter()
                    .flatten()
                    .filter_map(|op| op.operation_id.clone())
                    .collect::<Vec<_>>()
            })
            .collect();
        ids.sort();
        let before = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), before);
        assert!(ids.iter().all(|id| id.starts_with("erp.")), "{ids:?}");
        for wanted in [
            "erp.info",
            "erp.customers_create",
            "erp.invoices_pay",
            "erp.payments_cancel",
            "erp.reports_run",
        ] {
            assert!(ids.iter().any(|id| id == wanted), "{wanted}");
        }
        assert!(ids.len() >= 55, "{}", ids.len());
        assert!(!ids.iter().any(|id| id.contains("backup")), "{ids:?}");
    }
}
