//! Docs: spaces of pages with searchable `ProseMirror` content, revisions, comments and attachments.

pub mod access;
#[cfg(test)]
mod access_pg_tests;
pub mod after_derive;
pub mod blobs;
pub mod caller;
pub mod catchup;
pub mod config;
pub mod content;
pub mod content_routes;
pub mod convert;
pub mod copy;
#[cfg(test)]
mod core_pg_tests;
#[cfg(test)]
mod coverage_tests;
pub mod db;
pub mod derive;
pub mod derive_state;
pub mod diff;
pub mod error;
pub mod events;
pub mod health;
pub mod hub;
pub mod import;
pub mod landed;
pub mod limits;
pub mod live;
pub mod m3;
pub mod me;
pub mod moves;
pub mod page_reads;
pub mod pages;
pub mod personal;
pub mod principals;
pub mod recent;
pub mod resolve;
pub mod revs;
pub mod room;
pub mod share;
pub mod spaces;
pub mod stars;
pub mod templates;
pub mod trash;
pub mod tree;
pub mod unfurl;
pub mod upgrade;
pub mod versions;
pub mod watch;
pub mod widen;

pub use hub::{Docs, start};

use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDoc;
use utoipa::openapi::extensions::{Extensions, ExtensionsBuilder};

/// Migrations of this crate, versions 8000 to 8999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "docs",
        name: "Docs",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

fn routes(state: AppState) -> axum::Router {
    principals::routes(state.clone())
        .merge(me::routes(state.clone()))
        .merge(spaces::routes(state.clone()))
        .merge(tree::routes(state.clone()))
        .merge(stars::routes(state.clone()))
        .merge(recent::routes(state.clone()))
        .merge(pages::routes(state.clone()))
        .merge(page_reads::routes(state.clone()))
        .merge(moves::routes(state.clone()))
        .merge(copy::routes(state.clone()))
        .merge(trash::routes(state.clone()))
        .merge(templates::routes(state.clone()))
        .merge(live::routes(state.clone()))
        .merge(content_routes::routes(state.clone()))
        .merge(m3::routes(state.clone()))
        .merge(m3::replaces_v1(state.clone()))
        .merge(access::routes(state.clone()))
        .merge(resolve::routes(state.clone()))
        .merge(m3::search::routes(state.clone()))
        .merge(m3::labels::routes(state.clone()))
        .merge(m3::backlinks::routes(state.clone()))
        .merge(versions::routes(state.clone()))
        .merge(m3::attachments::routes(state.clone()))
        .merge(m3::export::routes(state.clone()))
        .merge(m3::events::routes(state.clone()))
        .merge(health::routes(state.clone()))
        .merge(unfurl::routes(state.clone()))
        .merge(import::routes(state))
}

fn openapi() -> OpenApiDoc {
    let mut doc = principals::Operations::openapi();
    for part in vec![
        me::Operations::openapi(),
        spaces::Operations::openapi(),
        tree::Operations::openapi(),
        stars::Operations::openapi(),
        recent::Operations::openapi(),
        pages::Operations::openapi(),
        page_reads::Operations::openapi(),
        moves::Operations::openapi(),
        copy::Operations::openapi(),
        trash::Operations::openapi(),
        templates::Operations::openapi(),
        content_routes::Operations::openapi(),
        m3::Operations::openapi(),
        m3::search::Operations::openapi(),
        m3::labels::Operations::openapi(),
        m3::backlinks::Operations::openapi(),
        versions::Operations::openapi(),
        m3::attachments::Operations::openapi(),
        m3::export::Operations::openapi(),
        m3::events::Operations::openapi(),
        health::Operations::openapi(),
        unfurl::Operations::openapi(),
        import::Operations::openapi(),
    ] {
        doc.merge(part);
    }
    doc.merge(m3::ReplacesV1::openapi());
    doc.merge(access::Operations::openapi());
    doc.merge(resolve::Operations::openapi());
    mark_destructive(&mut doc);
    doc
}

/// Operations that overwrite or delete, flagged `x-omz-destructive` for MCP hints.
const DESTRUCTIVE: &[&str] = &[
    "docs.space_delete",
    "docs.trash_purge",
    "docs.page_labels_set",
    "docs.page_access_update",
    "docs.space_access_update",
    "docs.page_content_put",
    "docs.page_ops",
    "docs.revision_restore",
];

fn mark_destructive(doc: &mut OpenApiDoc) {
    for item in doc.paths.paths.values_mut() {
        let ops = [
            &mut item.get,
            &mut item.put,
            &mut item.post,
            &mut item.delete,
            &mut item.patch,
        ];
        for op in ops.into_iter().flatten() {
            if op
                .operation_id
                .as_deref()
                .is_some_and(|id| DESTRUCTIVE.contains(&id))
            {
                let flag = ExtensionsBuilder::new()
                    .add("x-omz-destructive", true)
                    .build();
                op.extensions
                    .get_or_insert_with(Extensions::default)
                    .merge(flag);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use utoipa::openapi::RefOr;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};
    use tower::ServiceExt;

    use super::spec;

    const PATHS: [&str; 6] = [
        "/api/v1/docs/spaces",
        "/api/v1/docs/principals",
        "/api/v1/docs/me",
        "/api/v1/docs/starred",
        "/api/v1/docs/recent",
        "/api/v1/docs/templates",
    ];

    #[test]
    fn the_document_lists_the_v1_routes_and_the_picker() {
        let doc = (spec().openapi)();
        for path in PATHS {
            assert!(doc.paths.paths.contains_key(path), "{path}");
        }
    }

    const OPS: &[&str] = &[
        "docs.me_get",
        "docs.spaces_list",
        "docs.space_create",
        "docs.space_get",
        "docs.space_update",
        "docs.space_delete",
        "docs.space_restore",
        "docs.page_list",
        "docs.space_star",
        "docs.space_unstar",
        "docs.favorite_add",
        "docs.favorite_remove",
        "docs.favorites_list",
        "docs.recent_list",
        "docs.page_get",
        "docs.page_children",
        "docs.page_descendants",
        "docs.page_ancestors",
        "docs.page_create",
        "docs.page_update",
        "docs.page_move",
        "docs.page_copy",
        "docs.page_trash",
        "docs.trash_restore",
        "docs.trash_purge",
        "docs.trash_list",
        "docs.templates_list",
        "docs.template_create",
        "docs.template_get",
        "docs.template_update",
        "docs.template_delete",
        "docs.template_use",
        "docs.principals_list",
        "docs.space_access_get",
        "docs.space_access_update",
        "docs.page_access_get",
        "docs.page_access_update",
        "docs.resolve",
        "docs.page_labels_set",
        "docs.comments_list",
        "docs.comment_create",
        "docs.comment_resolve",
        "docs.page_content_put",
        "docs.page_ops",
        "docs.page_state",
        "docs.revision_restore",
    ];

    const PINNED_DESTRUCTIVE: &[&str] = &[
        "docs.space_delete",
        "docs.trash_purge",
        "docs.page_labels_set",
        "docs.page_access_update",
        "docs.space_access_update",
        "docs.page_content_put",
        "docs.page_ops",
        "docs.revision_restore",
    ];

    #[test]
    fn every_core_operation_is_documented_and_tagged() {
        let doc = (spec().openapi)();
        let mut found = HashMap::new();
        for item in doc.paths.paths.values() {
            let ops = [&item.get, &item.put, &item.post, &item.delete, &item.patch];
            for op in ops.into_iter().flatten() {
                if let Some(id) = op.operation_id.clone() {
                    found.insert(id, op.clone());
                }
            }
        }
        for &id in OPS {
            let op = found.get(id).unwrap_or_else(|| panic!("{id} missing"));
            assert_eq!(op.tags.as_deref(), Some(&["docs".to_owned()][..]), "{id}");
            let description = op.description.as_deref().unwrap_or_default();
            assert!(description.len() >= 80, "{id}: {description}");
            let destructive = op
                .extensions
                .as_ref()
                .is_some_and(|e| e.contains_key("x-omz-destructive"));
            assert_eq!(destructive, PINNED_DESTRUCTIVE.contains(&id), "{id}");
        }
        let params = |id: &str| -> Vec<String> {
            found
                .get(id)
                .and_then(|op| op.parameters.as_ref())
                .into_iter()
                .flatten()
                .filter_map(|p| match p {
                    RefOr::T(p) => Some(p.name.clone()),
                    RefOr::Ref(_) => None,
                })
                .collect()
        };
        assert!(params("docs.page_get").contains(&"format".to_owned()));
        assert!(params("docs.templates_list").contains(&"cursor".to_owned()));
        assert!(params("docs.space_delete").contains(&"confirm".to_owned()));
        for (id, names) in [
            (
                "docs.principals_list",
                &["q", "kinds", "limit", "cursor"][..],
            ),
            ("docs.quick_find", &["q", "space", "limit"][..]),
            ("docs.resolve", &["url"][..]),
            ("docs.page_access_get", &["id"][..]),
            ("docs.space_access_update", &["key"][..]),
        ] {
            let listed = params(id);
            for name in names {
                assert!(
                    listed.contains(&(*name).to_owned()),
                    "{id}: {name} in {listed:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_raw_put_on_a_page_answers_405_with_the_new_op() {
        let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
        let router = (spec().routes)(state);
        let request = Request::put("/api/v1/docs/pages/00000000-0000-7000-8000-000000000000")
            .body(Body::empty())
            .unwrap();
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn the_router_serves_the_v1_routes_and_the_picker() {
        let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
        let router = (spec().routes)(state);
        for path in PATHS {
            let request = Request::get(path).body(Body::empty()).unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_ne!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
    }
}
