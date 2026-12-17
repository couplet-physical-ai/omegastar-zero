//! Sharing and conversation: comments, reactions, mentions, notifications and access requests,
//! plus the watch and share routes; search, labels, backlinks, attachments, export and events.
//! [`replaces_v1`] holds the comment routes whose v0.1 forms still live in `handlers.rs`.

pub mod access_requests;
pub mod anchors;
pub mod attachments;
pub mod backlinks;
pub mod comment_reads;
pub mod comments;
pub mod events;
pub mod export;
pub mod labels;
pub mod mentions;
pub mod notify;
#[cfg(test)]
mod pg_tests;
pub mod reactions;
pub mod search;

use axum::Router;
use axum::routing::{get, patch, post, put};
use omz_core::AppState;
use utoipa::OpenApi;

use crate::watch;

#[derive(Debug, OpenApi)]
#[openapi(
    paths(
        comments::comment_update,
        comments::comment_delete,
        comments::comment_reopen,
        reactions::reaction_add,
        reactions::reaction_remove,
        watch::page_watch,
        watch::page_unwatch,
        watch::space_watch,
        watch::space_unwatch,
        access_requests::access_request_create,
        access_requests::access_request_withdraw,
        access_requests::access_requests_list,
        access_requests::access_request_grant,
        access_requests::access_request_deny
    ),
    components(schemas(
        comments::Comment,
        comments::CommentPatch,
        comments::CommentKind,
        comments::Resolved,
        reactions::Reaction,
        reactions::ReactionIn,
        reactions::Reactions,
        reactions::TargetKind,
        watch::WatchOut,
        access_requests::AskIn,
        access_requests::GrantIn,
        access_requests::Asked,
        access_requests::AccessRequest,
        access_requests::AccessRequestPage
    ))
)]
pub struct Operations;

/// The routes whose v0.1 forms (`docs.comments_list`, `docs.comment_create`, `docs.comment_resolve`)
/// still live in `handlers.rs`; merged where it goes.
#[derive(Debug, OpenApi)]
#[openapi(
    paths(
        comments::comments_list,
        comments::comment_create,
        comments::comment_resolve
    ),
    components(schemas(comments::NewComment, comment_reads::CommentPage))
)]
pub struct ReplacesV1;

pub fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/comments/{id}",
            patch(comments::comment_update).delete(comments::comment_delete),
        )
        .route(
            "/api/v1/docs/comments/{id}/reopen",
            post(comments::comment_reopen),
        )
        .route(
            "/api/v1/docs/reactions",
            put(reactions::reaction_add).delete(reactions::reaction_remove),
        )
        .route(
            "/api/v1/docs/pages/{id}/watch",
            put(watch::page_watch).delete(watch::page_unwatch),
        )
        .route(
            "/api/v1/docs/spaces/{key}/watch",
            put(watch::space_watch).delete(watch::space_unwatch),
        )
        .route(
            "/api/v1/docs/pages/{id}/access-requests",
            post(access_requests::access_request_create)
                .delete(access_requests::access_request_withdraw),
        )
        .route(
            "/api/v1/docs/access-requests",
            get(access_requests::access_requests_list),
        )
        .route(
            "/api/v1/docs/access-requests/{id}/grant",
            post(access_requests::access_request_grant),
        )
        .route(
            "/api/v1/docs/access-requests/{id}/deny",
            post(access_requests::access_request_deny),
        )
        .with_state(state)
}

pub fn replaces_v1(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/pages/{id}/comments",
            get(comments::comments_list).post(comments::comment_create),
        )
        .route(
            "/api/v1/docs/comments/{id}/resolve",
            post(comments::comment_resolve),
        )
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};
    use tower::ServiceExt;
    use utoipa::OpenApi;

    use super::{Operations, ReplacesV1, replaces_v1, routes};

    const OPS: [&str; 17] = [
        "docs.comments_list",
        "docs.comment_create",
        "docs.comment_update",
        "docs.comment_delete",
        "docs.comment_resolve",
        "docs.comment_reopen",
        "docs.reaction_add",
        "docs.reaction_remove",
        "docs.page_watch",
        "docs.page_unwatch",
        "docs.space_watch",
        "docs.space_unwatch",
        "docs.access_request_create",
        "docs.access_request_withdraw",
        "docs.access_requests_list",
        "docs.access_request_grant",
        "docs.access_request_deny",
    ];

    #[test]
    fn every_operation_has_its_id_and_a_description() {
        let mut doc = Operations::openapi();
        doc.merge(ReplacesV1::openapi());
        let mut found: Vec<String> = Vec::new();
        for item in doc.paths.paths.values() {
            for op in [&item.get, &item.put, &item.post, &item.delete, &item.patch]
                .into_iter()
                .flatten()
            {
                assert!(
                    op.description.as_ref().is_some_and(|d| d.len() > 80),
                    "{:?}",
                    op.operation_id
                );
                found.extend(op.operation_id.clone());
            }
        }
        found.sort();
        let mut want: Vec<String> = OPS.iter().map(|op| (*op).to_owned()).collect();
        want.sort();
        assert_eq!(found, want);
    }

    #[tokio::test]
    async fn the_router_serves_every_path() {
        let state =
            AppState::new(Config::default(), vec![crate::spec()], setup_authenticator).unwrap();
        let router = routes(state.clone()).merge(replaces_v1(state));
        let id = "01930000-0000-7000-8000-000000000001";
        for (method, path) in [
            ("GET", format!("/api/v1/docs/pages/{id}/comments")),
            ("POST", format!("/api/v1/docs/comments/{id}/resolve")),
            ("POST", format!("/api/v1/docs/comments/{id}/reopen")),
            ("PATCH", format!("/api/v1/docs/comments/{id}")),
            ("PUT", "/api/v1/docs/reactions".to_owned()),
            ("PUT", format!("/api/v1/docs/pages/{id}/watch")),
            ("DELETE", "/api/v1/docs/spaces/ENG/watch".to_owned()),
            ("POST", format!("/api/v1/docs/pages/{id}/access-requests")),
            ("DELETE", format!("/api/v1/docs/pages/{id}/access-requests")),
            ("GET", "/api/v1/docs/access-requests".to_owned()),
            ("POST", format!("/api/v1/docs/access-requests/{id}/grant")),
            ("POST", format!("/api/v1/docs/access-requests/{id}/deny")),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(&path)
                .body(Body::empty())
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_ne!(response.status(), StatusCode::NOT_FOUND, "{method} {path}");
            assert_ne!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {path}"
            );
        }
    }
}
