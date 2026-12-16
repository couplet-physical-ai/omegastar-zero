//! The task engine's HTTP API (Kaneo 2.53, under `<engine>/api`). People's calls carry their own API
//! key; only administration (people, keys, roles, webhooks) uses the system account's session.

use std::time::Duration;

use axum::http::{Method, StatusCode};
use omz_core::{Error, Result};
use reqwest::{Client, Response};
use serde_json::{Value, json};
use url::Url;

/// The response header Kaneo's sign-in puts the session token in.
const AUTH_TOKEN_HEADER: &str = "set-auth-token";
const TIMEOUT: Duration = Duration::from_secs(30);
const HINT: &str = "tasks.admin_status shows how the task engine is doing.";

/// One request to the engine.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Call {
    method: Method,
    path: Vec<String>,
    query: Vec<(String, String)>,
    body: Option<Value>,
    what: &'static str,
}

impl Call {
    fn new(method: Method, path: &[&str]) -> Self {
        Self {
            method,
            path: path.iter().map(|part| (*part).to_owned()).collect(),
            query: Vec::new(),
            body: None,
            what: "task item",
        }
    }

    pub(crate) fn get(path: &[&str]) -> Self {
        Self::new(Method::GET, path)
    }

    pub(crate) fn delete(path: &[&str]) -> Self {
        Self::new(Method::DELETE, path)
    }

    pub(crate) fn post(path: &[&str], body: Value) -> Self {
        Self::new(Method::POST, path).body(body)
    }

    pub(crate) fn put(path: &[&str], body: Value) -> Self {
        Self::new(Method::PUT, path).body(body)
    }

    pub(crate) fn patch(path: &[&str], body: Value) -> Self {
        Self::new(Method::PATCH, path).body(body)
    }

    fn body(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    pub(crate) fn query(mut self, key: &str, value: impl Into<String>) -> Self {
        self.query.push((key.to_owned(), value.into()));
        self
    }

    /// What a 404 says was not found.
    pub(crate) fn what(mut self, what: &'static str) -> Self {
        self.what = what;
        self
    }
}

#[cfg(test)]
impl Call {
    /// `METHOD path body`, for tests.
    pub(crate) fn line(&self) -> String {
        let body = self.body.as_ref().map(Value::to_string).unwrap_or_default();
        format!("{} {} {body}", self.method, self.path.join("/"))
    }

    /// The query string pairs, for tests.
    pub(crate) fn pairs(&self) -> String {
        format!("{:?}", self.query)
    }
}

/// A client for one engine.
#[derive(Debug, Clone)]
pub(crate) struct Kaneo {
    http: Client,
    api: Url,
    origin: String,
}

impl Kaneo {
    /// `engine` is the engine's root URL; `origin` the browser origin it trusts, which it checks on every call.
    pub(crate) fn new(http: &Client, engine: &str, origin: &str) -> Result<Self> {
        let mut api = Url::parse(engine).map_err(|error| bad_engine(&error.to_string()))?;
        if api.cannot_be_a_base() || !matches!(api.scheme(), "http" | "https") {
            return Err(bad_engine("it is not an http(s) URL"));
        }
        api.set_query(None);
        api.path_segments_mut()
            .map_err(|()| bad_engine("it has no path"))?
            .pop_if_empty()
            .push("api");
        Ok(Self {
            http: http.clone(),
            api,
            origin: origin.trim_end_matches('/').to_owned(),
        })
    }

    pub(crate) fn root(&self) -> String {
        let mut root = self.api.clone();
        if let Ok(mut segments) = root.path_segments_mut() {
            segments.pop();
        }
        root.as_str().trim_end_matches('/').to_owned()
    }

    fn url(&self, path: &[String]) -> Result<Url> {
        let mut url = self.api.clone();
        url.path_segments_mut()
            .map_err(|()| bad_engine("it has no path"))?
            .extend(path);
        Ok(url)
    }

    async fn send(&self, call: &Call, bearer: Option<&str>) -> Result<Response> {
        let mut request = self
            .http
            .request(call.method.clone(), self.url(&call.path)?)
            .header("origin", &self.origin)
            .timeout(TIMEOUT);
        if !call.query.is_empty() {
            request = request.query(&call.query);
        }
        if let Some(body) = &call.body {
            request = request.json(body);
        }
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        request.send().await.map_err(upstream)
    }

    /// Sends `call` with `bearer`, an API key or a session token, and answers the JSON body.
    pub(crate) async fn run(&self, call: &Call, bearer: &str) -> Result<Value> {
        let response = self.send(call, Some(bearer)).await?;
        answer(response, call.what).await
    }

    /// Signs in with email and password and answers the session token.
    pub(crate) async fn sign_in(&self, email: &str, password: &str) -> Result<String> {
        let call = Call::post(
            &["auth", "sign-in", "email"],
            json!({"email": email, "password": password}),
        );
        self.session_of(&call, None).await
    }

    /// Makes an account with a password and answers its session token.
    pub(crate) async fn sign_up(&self, name: &str, email: &str, password: &str) -> Result<String> {
        let call = Call::post(
            &["auth", "sign-up", "email"],
            json!({"name": name, "email": email, "password": password}),
        );
        self.session_of(&call, None).await
    }

    /// A session as `user`, made by the admin session `admin`; it lasts an hour.
    pub(crate) async fn impersonate(&self, admin: &str, user: &str) -> Result<String> {
        let call = Call::post(
            &["auth", "admin", "impersonate-user"],
            json!({"userId": user}),
        )
        .what("engine user");
        self.session_of(&call, Some(admin)).await
    }

    async fn session_of(&self, call: &Call, bearer: Option<&str>) -> Result<String> {
        let response = self.send(call, bearer).await?;
        let token = response
            .headers()
            .get(AUTH_TOKEN_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        answer(response, call.what).await?;
        token.ok_or_else(|| engine_error("the task engine answered no session token".to_owned()))
    }

    /// Whether the engine answers its health check.
    pub(crate) async fn healthy(&self) -> bool {
        self.send(&Call::get(&["health"]), None)
            .await
            .is_ok_and(|response| response.status().is_success())
    }
}

/// The JSON of a 2xx answer, `null` for an empty one; an error for anything else.
pub(crate) async fn answer(response: Response, what: &'static str) -> Result<Value> {
    let status = response.status();
    let bytes = response.bytes().await.map_err(upstream)?;
    let body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    if status.is_success() {
        Ok(body)
    } else {
        Err(refused(status, &body, what))
    }
}

/// The engine's refusal as an OMZ error.
pub(crate) fn refused(status: StatusCode, body: &Value, what: &'static str) -> Error {
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .map_or_else(|| body.to_string(), str::to_owned);
    match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => Error::BadRequest {
            code: "tasks_rejected",
            message,
        },
        StatusCode::UNAUTHORIZED => Error::Domain {
            status: StatusCode::BAD_GATEWAY,
            code: UNAUTHORIZED,
            message: format!("the task engine refused the credentials: {message}"),
            hint: HINT,
        },
        StatusCode::FORBIDDEN => Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "tasks_forbidden",
            message,
            hint: "Only project members and admins may do this.",
        },
        StatusCode::NOT_FOUND => Error::NotFound { what },
        StatusCode::CONFLICT => Error::Conflict {
            code: "tasks_conflict",
            message,
        },
        StatusCode::TOO_MANY_REQUESTS => Error::Domain {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "tasks_rate_limited",
            message,
            hint: "Wait a minute, then try again.",
        },
        _ => engine_error(format!("the task engine answered {status}: {message}")),
    }
}

/// The code of [`refused`] for a 401: an API key or session the engine no longer knows.
pub(crate) const UNAUTHORIZED: &str = "tasks_engine_unauthorized";

/// Whether `error` is the engine refusing credentials, which a new key or session fixes.
pub(crate) fn is_unauthorized(error: &Error) -> bool {
    matches!(error, Error::Domain { code, .. } if *code == UNAUTHORIZED)
}

pub(crate) fn engine_error(message: String) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "tasks_engine_error",
        message,
        hint: HINT,
    }
}

fn bad_engine(reason: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "tasks_engine_url",
        message: format!("the task engine URL is not usable: {reason}"),
        hint: HINT,
    }
}

fn upstream(source: reqwest::Error) -> Error {
    Error::Upstream {
        service: "tasks",
        source,
    }
}

#[cfg(test)]
mod tests {
    use axum::http::{Method, StatusCode};
    use omz_core::Error;
    use omz_core::crypto::install_crypto_provider;
    use reqwest::Client;
    use serde_json::json;

    use super::{Call, Kaneo, is_unauthorized, refused};

    #[test]
    fn calls_build_their_path_query_and_body() {
        let call = Call::put(&["task", "status", "t/1"], json!({"status": "done"}))
            .query("a", "1")
            .what("task");
        assert_eq!(call.method, Method::PUT);
        assert_eq!(call.path, ["task", "status", "t/1"]);
        assert_eq!(call.query, [("a".to_owned(), "1".to_owned())]);
        assert_eq!(call.body, Some(json!({"status": "done"})));
        assert_eq!(call.what, "task");
        for (made, method) in [
            (Call::get(&["x"]), Method::GET),
            (Call::delete(&["x"]), Method::DELETE),
            (Call::post(&["x"], json!(1)), Method::POST),
            (Call::patch(&["x"], json!(1)), Method::PATCH),
        ] {
            assert_eq!(made.method, method);
        }
        assert_eq!(Call::get(&[]).what, "task item");
    }

    #[test]
    fn urls_sit_under_the_api_with_each_part_encoded() {
        install_crypto_provider();
        let http = Client::new();
        let kaneo = Kaneo::new(&http, "http://127.0.0.1:8480/?x=1", "http://o.test/").unwrap();
        assert_eq!(kaneo.origin, "http://o.test");
        assert_eq!(kaneo.root(), "http://127.0.0.1:8480");
        let url = kaneo.url(&["task".to_owned(), "a/b c".to_owned()]).unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:8480/api/task/a%2Fb%20c");
        let nested = Kaneo::new(&http, "https://h.test/engine/", "o").unwrap();
        assert_eq!(nested.root(), "https://h.test/engine");
        for bad in ["not a url", "mailto:x@y.z", "ftp://h.test/"] {
            assert!(Kaneo::new(&http, bad, "o").is_err(), "{bad}");
        }
    }

    #[test]
    fn refusals_map_to_omz_errors() {
        let body = json!({"message": "nope", "code": "X"});
        let cases = [
            (StatusCode::BAD_REQUEST, 400, "tasks_rejected"),
            (StatusCode::UNPROCESSABLE_ENTITY, 400, "tasks_rejected"),
            (StatusCode::UNAUTHORIZED, 502, "tasks_engine_unauthorized"),
            (StatusCode::FORBIDDEN, 403, "tasks_forbidden"),
            (StatusCode::NOT_FOUND, 404, "not_found"),
            (StatusCode::CONFLICT, 409, "tasks_conflict"),
            (StatusCode::TOO_MANY_REQUESTS, 429, "tasks_rate_limited"),
            (StatusCode::INTERNAL_SERVER_ERROR, 502, "tasks_engine_error"),
        ];
        for (status, http, code) in cases {
            let error = refused(status, &body, "task");
            assert_eq!(error.status().as_u16(), http, "{status}");
            assert_eq!(error.body().error.code, code, "{status}");
            assert_eq!(is_unauthorized(&error), status == StatusCode::UNAUTHORIZED);
        }
        let plain = refused(StatusCode::BAD_REQUEST, &json!("text"), "task");
        assert!(matches!(plain, Error::BadRequest { message, .. } if message == "\"text\""));
    }
}
