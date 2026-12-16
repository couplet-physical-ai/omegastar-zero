//! Calls to the signing engine's API v2 (`/api/v2`) with one person's token, so the engine acts as them.

use std::fmt::{self, Debug, Formatter};
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{Error, Result};
use reqwest::multipart::{Form, Part};
use reqwest::{Client, Method, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use serde_json::Value;

const TIMEOUT: Duration = Duration::from_secs(60);

/// The engine's API, as one person.
#[derive(Clone)]
pub(crate) struct Documenso {
    http: Client,
    /// `http://<address>`, without the `/api/v2`.
    base: String,
    token: String,
}

impl Debug for Documenso {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("Documenso")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

/// What the engine answered when it refused a call.
pub(crate) fn refused(status: StatusCode, body: &str) -> Error {
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| body.chars().take(300).collect());
    match status {
        StatusCode::NOT_FOUND => Error::NotFound { what: "document" },
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => Error::Domain {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "sign_invalid",
            message: format!("the signing engine refused it: {message}"),
            hint: "Check the values and try again.",
        },
        StatusCode::CONFLICT => Error::Conflict {
            code: "sign_conflict",
            message: format!("the signing engine refused it: {message}"),
        },
        other => Error::Domain {
            status: StatusCode::BAD_GATEWAY,
            code: "sign_engine",
            message: format!("the signing engine answered {}: {message}", other.as_u16()),
            hint: "services.logs sign shows what the engine wrote.",
        },
    }
}

fn unreachable_engine(error: &reqwest::Error) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "sign_engine",
        message: format!("the signing engine does not answer: {error}"),
        hint: "sign.admin_status shows whether it runs; services.logs sign what it wrote.",
    }
}

impl Documenso {
    pub(crate) fn new(http: Client, base: &str, token: &str) -> Self {
        Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
            token: token.to_owned(),
        }
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http
            .request(method, format!("{}/api/v2{path}", self.base))
            .header("authorization", format!("Bearer {}", self.token))
            .timeout(TIMEOUT)
    }

    async fn send(builder: RequestBuilder) -> Result<Response> {
        let response = builder
            .send()
            .await
            .map_err(|error| unreachable_engine(&error))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let body = response.text().await.unwrap_or_default();
        Err(refused(status, &body))
    }

    async fn json<T: DeserializeOwned>(builder: RequestBuilder) -> Result<T> {
        let response = Self::send(builder).await?;
        let bytes = response
            .bytes()
            .await
            .map_err(|error| unreachable_engine(&error))?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// `GET <path>` with `query`.
    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<T> {
        Self::json(self.request(Method::GET, path).query(query)).await
    }

    /// `POST <path>` with a JSON body.
    pub(crate) async fn post<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T> {
        Self::json(self.request(Method::POST, path).json(body)).await
    }

    /// `POST <path>` with a JSON body, when only success matters.
    pub(crate) async fn call(&self, path: &str, body: &Value) -> Result<()> {
        Self::send(self.request(Method::POST, path).json(body))
            .await
            .map(drop)
    }

    /// `POST <path>` with the multipart form the engine's create calls take: `payload` JSON and `file`.
    pub(crate) async fn upload<T: DeserializeOwned>(
        &self,
        path: &str,
        payload: &Value,
        file_name: &str,
        pdf: Vec<u8>,
    ) -> Result<T> {
        let file = Part::bytes(pdf)
            .file_name(file_name.to_owned())
            .mime_str("application/pdf")
            .map_err(|error| unreachable_engine(&error))?;
        let payload = Part::text(payload.to_string())
            .mime_str("application/json")
            .map_err(|error| unreachable_engine(&error))?;
        let form = Form::new().part("payload", payload).part("file", file);
        Self::json(self.request(Method::POST, path).multipart(form)).await
    }

    /// The bytes `GET <path>` answers, such as a PDF.
    pub(crate) async fn bytes(&self, path: &str, query: &[(&str, String)]) -> Result<Vec<u8>> {
        let response = Self::send(self.request(Method::GET, path).query(query)).await?;
        Ok(response
            .bytes()
            .await
            .map_err(|error| unreachable_engine(&error))?
            .to_vec())
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use omz_core::Error;
    use omz_core::crypto::install_crypto_provider;

    use super::{Documenso, refused};

    #[test]
    fn refusals_keep_the_engines_words() {
        let invalid = refused(
            StatusCode::BAD_REQUEST,
            r#"{"message":"title is required"}"#,
        );
        let body = invalid.body().error;
        assert_eq!(body.code, "sign_invalid");
        assert!(
            body.message.contains("title is required"),
            "{}",
            body.message
        );
        assert!(matches!(
            refused(StatusCode::NOT_FOUND, ""),
            Error::NotFound { .. }
        ));
        let failed = refused(StatusCode::INTERNAL_SERVER_ERROR, "boom")
            .body()
            .error;
        assert_eq!(failed.code, "sign_engine");
        assert!(failed.message.contains("500: boom"), "{}", failed.message);
        assert_eq!(
            refused(StatusCode::CONFLICT, "{}").body().error.code,
            "sign_conflict"
        );
    }

    #[test]
    fn the_client_never_shows_its_token() {
        install_crypto_provider();
        let client = Documenso::new(
            reqwest::Client::new(),
            "http://10.43.0.5:8780/",
            "api_secret",
        );
        let shown = format!("{client:?}");
        assert!(shown.contains("http://10.43.0.5:8780"), "{shown}");
        assert!(!shown.contains("api_secret"), "{shown}");
    }
}
