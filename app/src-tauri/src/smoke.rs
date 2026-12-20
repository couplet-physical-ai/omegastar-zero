//! `--smoke`: the app's own pinned connection, exercised without a window.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_profile::{Profile, Secret};
use serde_json::{Value, json};

use crate::server::{AppError, RequestIn, Server, asset_allowed};

/// An account to sign in with during the smoke check.
#[derive(Debug, Clone, Copy)]
pub struct Login<'a> {
    pub email: &'a str,
    pub password: &'a str,
}

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

async fn call(
    server: &Server,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, AppError> {
    let response = server
        .request(RequestIn {
            method: method.to_owned(),
            path: path.to_owned(),
            headers: [("content-type".to_owned(), "application/json".to_owned())].into(),
            body: body.map(|b| STANDARD.encode(b.to_string())),
        })
        .await?;
    let parsed = serde_json::from_slice(&STANDARD.decode(response.body)?).unwrap_or(Value::Null);
    if (200..300).contains(&response.status) {
        Ok(parsed)
    } else {
        Err(AppError::Status {
            path: path.to_owned(),
            status: response.status,
        })
    }
}

/// Fetches `/healthz` pinned to `fingerprint`, then with `login` signs in and reads `/api/me`, `/api/modules`
/// and each plugin's remote entry over the session the app would keep. Returns one line per step.
pub(crate) async fn check(
    url: &str,
    fingerprint: &str,
    login: Option<Login<'_>>,
) -> Result<Vec<String>, AppError> {
    let mut profile = Profile {
        url: url.to_owned(),
        fingerprint: Some(fingerprint.to_owned()).filter(|f| !f.is_empty()),
        ..Profile::default()
    };
    let health = call(&Server::new(&profile)?, "GET", "/healthz", None).await?;
    let mut lines = vec![format!("healthz {health}")];
    let Some(login) = login else {
        return Ok(lines);
    };
    let answer = call(
        &Server::new(&profile)?,
        "POST",
        "/api/auth/login",
        Some(&json!({"email": login.email, "password": login.password})),
    )
    .await?;
    profile.session = Some(Secret::from(text(&answer, "session")));
    let server = Server::new(&profile)?;
    let me = call(&server, "GET", "/api/me", None).await?;
    lines.push(format!(
        "signed in as {} <{}>",
        text(&me, "name"),
        text(&me, "email")
    ));
    let modules = call(&server, "GET", "/api/modules", None).await?;
    let names: Vec<String> = modules
        .get("items")
        .and_then(Value::as_array)
        .map_or_default(|all| all.iter().map(|m| text(m, "id")).collect());
    lines.push(format!("modules {}", names.join(" ")));
    lines.extend(plugin_lines(&server).await?);
    Ok(lines)
}

/// Each plugin in the person's layout, its remote entry fetched as the web view's `omzserver` scheme fetches it.
async fn plugin_lines(server: &Server) -> Result<Vec<String>, AppError> {
    let layout = call(server, "GET", "/api/v1/platform/layout", None).await?;
    let mut lines = Vec::new();
    for plugin in layout
        .get("plugins")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = text(plugin, "id");
        let entry = plugin
            .pointer("/remote/entry")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if asset_allowed(entry) {
            let asset = server.asset(entry).await?;
            lines.push(format!(
                "plugin {id} {entry} {} {} bytes",
                asset.status,
                asset.body.len()
            ));
        } else {
            lines.push(format!("plugin {id} loads from {entry}, not this server"));
        }
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;

    use super::{Login, check};
    use crate::server::AppError;

    fn bearer(headers: &HeaderMap) -> &str {
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }

    async fn serve() -> String {
        let app = Router::new()
            .route(
                "/healthz",
                get(|| async { Json(json!({"ok": true, "mode": "ready"})) }),
            )
            .route(
                "/api/auth/login",
                post(|Json(body): Json<Value>| async move {
                    if body["password"] == "right" {
                        (StatusCode::OK, Json(json!({"session": "omz_s_7"})))
                    } else {
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": {"code": "unauthorized"}})),
                        )
                    }
                }),
            )
            .route(
                "/api/me",
                get(|headers: HeaderMap| async move {
                    if bearer(&headers) == "Bearer omz_s_7" {
                        (
                            StatusCode::OK,
                            Json(json!({"name": "Ada", "email": "ada@example.com"})),
                        )
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({})))
                    }
                }),
            )
            .route(
                "/api/modules",
                get(|| async { Json(json!({"items": [{"id": "people"}, {"id": "chat"}]})) }),
            )
            .route(
                "/api/v1/platform/layout",
                get(|| async {
                    Json(json!({"plugins": [
                        {"id": "board", "remote": {"entry": "/plugins/board/remoteEntry.js?v=1"}},
                        {"id": "far", "remote": {"entry": "https://plugins.example.com/far/remoteEntry.js"}},
                    ]}))
                }),
            )
            .route(
                "/plugins/board/remoteEntry.js",
                get(|headers: HeaderMap| async move {
                    if bearer(&headers) == "Bearer omz_s_7" {
                        (StatusCode::OK, "export {};")
                    } else {
                        (StatusCode::UNAUTHORIZED, "")
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn without_an_account_only_health_is_checked() {
        let url = serve().await;
        let lines = check(&url, "", None).await.unwrap();
        assert_eq!(lines, [r#"healthz {"mode":"ready","ok":true}"#]);
    }

    #[tokio::test]
    async fn signing_in_carries_the_session_to_later_requests() {
        let url = serve().await;
        let login = Login {
            email: "ada@example.com",
            password: "right",
        };
        let lines = check(&url, "", Some(login)).await.unwrap();
        assert_eq!(
            lines[1..],
            [
                "signed in as Ada <ada@example.com>",
                "modules people chat",
                "plugin board /plugins/board/remoteEntry.js?v=1 200 10 bytes",
                "plugin far loads from https://plugins.example.com/far/remoteEntry.js, not this server",
            ]
        );
    }

    #[tokio::test]
    async fn a_malformed_fingerprint_is_refused_before_any_request() {
        let url = serve().await;
        let error = check(&url, "not-hex", None).await.unwrap_err();
        assert!(matches!(error, AppError::Profile(_)), "{error}");
    }

    #[tokio::test]
    async fn a_refused_sign_in_names_the_step_and_status() {
        let url = serve().await;
        let login = Login {
            email: "ada@example.com",
            password: "wrong",
        };
        let error = check(&url, "", Some(login)).await.unwrap_err();
        assert!(
            matches!(&error, AppError::Status { path, status: 401 } if path == "/api/auth/login"),
            "{error}"
        );
    }
}
