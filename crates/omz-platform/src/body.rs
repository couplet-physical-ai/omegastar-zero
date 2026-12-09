use axum::Json;
use axum::extract::{FromRequest, Request};
use omz_core::Error;
use serde::de::DeserializeOwned;

/// A JSON request body whose rejection answers in the shared error shape (`400 invalid_body`).
#[derive(Debug)]
pub(crate) struct Body<T>(pub(crate) T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Body<T> {
    type Rejection = Error;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(request, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(rejection) => Err(Error::BadRequest {
                code: "invalid_body",
                message: rejection.body_text(),
            }),
        }
    }
}
