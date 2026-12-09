//! The generated config APIs as tools, against PostgreSQL. Skips when `OMZ_TEST_DATABASE_URL` is unset.

#[cfg(test)]
mod tests {
    use std::env;
    use std::future::ready;
    use std::str::FromStr;

    use axum::body::{Body, to_bytes};
    use axum::extract::{Request as Incoming, State};
    use axum::http::StatusCode;
    use axum::http::{HeaderMap, Request, header};
    use axum::middleware::{Next, from_fn_with_state};
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::auth::AuthFuture;
    use omz_core::config::{Secret, Service};
    use omz_core::module::{self, ModuleState};
    use omz_core::{Actor, AppState, Config, Db};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use tower::ServiceExt;
    use uuid::Uuid;

    fn admin<'a>(_state: &'a AppState, _headers: &'a HeaderMap) -> AuthFuture<'a> {
        Box::pin(ready(Ok(Actor::User {
            id: Uuid::now_v7(),
            email: "admin@example.com".into(),
            roles: vec!["admin".into()],
        })))
    }

    async fn authenticate(
        State(state): State<AppState>,
        mut request: Incoming,
        next: Next,
    ) -> Response {
        match (state.authenticator())(&state, request.headers()).await {
            Ok(actor) => {
                request.extensions_mut().insert(actor);
                next.run(request).await
            }
            Err(error) => error.into_response(),
        }
    }

    async fn rpc(app: &Router, method: &str, params: Value) -> Value {
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let request = Request::post("/mcp")
            .header(header::HOST, "localhost")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::AUTHORIZATION, "Bearer any")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let bytes = to_bytes(response.into_body(), 1 << 22).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn config_apis_become_tools_while_the_platform_is_enabled() {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return;
        };
        let server = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_t_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&server)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);

        let state = AppState::new(
            Config::default(),
            vec![omz_platform::spec(), omz_mcp::spec()],
            admin,
        )
        .unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        let auth = from_fn_with_state(state.clone(), authenticate);
        let api = (omz_platform::spec().routes)(state.clone()).layer(auth.clone());
        let app = omz_mcp::routes(state.clone(), api).layer(auth);

        let spec =
            json!({"title": "Tickets", "fields": {"title": {"type": "string", "required": true}}});
        let saved = rpc(
            &app,
            "tools/call",
            json!({"name": "api_request", "arguments": {
                "method": "POST", "path": "/api/v1/platform/apis",
                "body": {"slug": "tickets", "spec": spec}
            }}),
        )
        .await;
        assert_eq!(saved["result"]["isError"], json!(false), "{saved}");

        let doc = serde_json::to_value(omz_mcp::openapi(&state).await).unwrap();
        assert!(
            doc["paths"]["/api/v1/x/tickets"]["post"].is_object(),
            "{doc}"
        );
        let list = rpc(&app, "tools/list", json!({})).await;
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"x_tickets_create"), "{names:?}");
        let created = rpc(
            &app,
            "tools/call",
            json!({"name": "x_tickets_create", "arguments": {"body": {"title": "first"}}}),
        )
        .await;
        assert_eq!(
            created["result"]["structuredContent"]["title"],
            json!("first"),
            "{created}"
        );

        module::set_state(&state, "platform", ModuleState::Disabled)
            .await
            .unwrap();
        let doc = serde_json::to_value(omz_mcp::openapi(&state).await).unwrap();
        assert_eq!(doc["paths"], json!({}));

        drop(state);
        sqlx::query(AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
            .execute(&server)
            .await
            .unwrap();
    }

    /// A new database next to `OMZ_TEST_DATABASE_URL`: the server pool, its name and its URL.
    async fn database() -> Option<(PgPool, String, String)> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let server = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_t_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&server)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        Some((server, name, url.to_string()))
    }

    /// A Keycloak that knows every user and takes every change, as a photo upload needs.
    async fn keycloak() -> String {
        let router = Router::new()
            .route(
                "/kc/realms/master/protocol/openid-connect/token",
                post(|| async { Json(json!({"access_token": "t", "expires_in": 300})) }),
            )
            .route(
                "/kc/admin/realms/omz/users/{id}",
                get(|| async { Json(json!({"enabled": true})) })
                    .put(|| async { StatusCode::NO_CONTENT }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/kc", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        url
    }

    /// The People routes behind MCP, and the pool of their database.
    async fn people_app(url: &str) -> (AppState, Router, PgPool) {
        let config = Config {
            keycloak: Service {
                url: Some(keycloak().await),
                admin_user: Some("admin".into()),
                admin_password: Some(Secret::new("pw")),
            },
            ..Config::default()
        };
        let state =
            AppState::new(config, vec![omz_people::spec(), omz_mcp::spec()], admin).unwrap();
        state
            .attach_db(Db::connect(url).await.unwrap())
            .await
            .unwrap();
        let pool = state.db().unwrap().pool().clone();
        let auth = from_fn_with_state(state.clone(), authenticate);
        let api = (omz_people::spec().routes)(state.clone()).layer(auth.clone());
        let app = omz_mcp::routes(state.clone(), api).layer(auth);
        (state, app, pool)
    }

    #[tokio::test]
    async fn uploads_reach_the_people_photo_route_as_multipart() {
        use base64::Engine;
        use base64::engine::general_purpose::STANDARD;

        let Some((server, name, url)) = database().await else {
            return;
        };
        let (state, app, pool) = people_app(&url).await;
        let person = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name) VALUES ($1, 'ann@example.com', 'Ann')",
        )
        .bind(person)
        .execute(&pool)
        .await
        .unwrap();

        let png = b"\x89PNG\r\n\x1a\nfirst".to_vec();
        let file = |bytes: &[u8]| json!([{"field": "file", "filename": "ann.png", "content_base64": STANDARD.encode(bytes)}]);
        let set = rpc(
            &app,
            "tools/call",
            json!({"name": "people_photo_upload", "arguments": {"id": person, "files": file(&png)}}),
        )
        .await;
        assert_eq!(
            set["result"]["structuredContent"]["content_type"],
            json!("image/png"),
            "{set}"
        );
        let stored: (Vec<u8>, String, i32) = sqlx::query_as(
            "SELECT photo, photo_content_type, photo_version FROM omz.people WHERE id = $1",
        )
        .bind(person)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, (png, "image/png".to_owned(), 1));

        let raw = rpc(
            &app,
            "tools/call",
            json!({"name": "api_request", "arguments": {
                "method": "POST", "path": format!("/api/v1/people/{person}/photo"),
                "files": [{"field": "file", "filename": "ann", "content_type": "image/webp", "content_base64": STANDARD.encode(b"RIFF")}]
            }}),
        )
        .await;
        assert_eq!(
            raw["result"]["structuredContent"],
            json!({"id": person, "content_type": "image/webp", "version": 2}),
            "{raw}"
        );
        let wrong = rpc(
            &app,
            "tools/call",
            json!({"name": "api_request", "arguments": {
                "method": "POST", "path": format!("/api/v1/people/{person}/photo"),
                "files": [{"field": "photo", "filename": "a.png", "content_base64": "AA=="}]
            }}),
        )
        .await;
        assert_eq!(wrong["result"]["isError"], json!(true), "{wrong}");
        assert!(
            wrong["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("invalid_multipart"),
            "{wrong}"
        );

        drop(state);
        sqlx::query(AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
            .execute(&server)
            .await
            .unwrap();
    }
}
