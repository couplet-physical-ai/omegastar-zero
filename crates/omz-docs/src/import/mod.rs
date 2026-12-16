//! The importer's routes under `/api/v1/docs/import`, for `docs:admin` only: an importer such as the Confluence
//! CLI finds out where a source record landed before it writes again.

pub mod map;
#[cfg(test)]
mod pg_tests;

use axum::Router;
use axum::extract::{FromRequestParts, Query};
use axum::http::Uri;
use axum::http::request::Parts;
use omz_core::{Actor, AppState, Error, Result};
use serde::de::DeserializeOwned;

use crate::caller::{Caller, DOCS_ADMIN};

pub(crate) use map::Operations;

pub(crate) fn routes(state: AppState) -> Router {
    map::routes(state)
}

/// An import route's caller. Anyone without `docs:admin` gets 403 before the path, query or body is read.
#[derive(Debug, Clone)]
pub struct Importer(pub Caller);

impl FromRequestParts<AppState> for Importer {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        parts
            .extensions
            .get::<Actor>()
            .unwrap_or(&Actor::Anonymous)
            .require(DOCS_ADMIN)?;
        Caller::from_request_parts(parts, state).await.map(Self)
    }
}

/// The query of `uri`, parsed only once the caller is known to be an importer.
pub fn query<T: DeserializeOwned>(uri: &Uri) -> Result<T> {
    Query::<T>::try_from_uri(uri)
        .map(|Query(q)| q)
        .map_err(|e| Error::BadRequest {
            code: "invalid_query",
            message: e.body_text(),
        })
}
