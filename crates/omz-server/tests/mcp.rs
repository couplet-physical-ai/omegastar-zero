#[cfg(test)]
mod tests {
    use std::future::ready;

    use axum::body::{Body, to_bytes};
    use axum::extract::{Path, Query};
    use axum::http::{HeaderMap, Request, StatusCode, header};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::auth::{AuthFuture, setup_authenticator};
    use omz_core::module::ModuleSpec;
    use omz_core::{Actor, AppState, Config, Error};
    use omz_server::{modules, router};
    use serde::Deserialize;
    use serde_json::{Value, json};
    use tower::ServiceExt;
    use utoipa::{OpenApi, ToSchema};
    use uuid::Uuid;

    #[derive(Debug, Deserialize, ToSchema)]
    struct NewItem {
        /// Name of the item
        name: String,
    }

    #[derive(Debug, Deserialize)]
    struct Verbosity {
        verbose: Option<bool>,
    }

    /// Read one item
    #[utoipa::path(get, path = "/api/v1/test/items/{id}", operation_id = "test.get", tag = "test",
        params(("id" = String, Path, description = "Item id"), ("verbose" = Option<bool>, Query)),
        responses((status = 200, description = "The item")))]
    async fn get_item(
        actor: Actor,
        Path(id): Path<String>,
        Query(q): Query<Verbosity>,
    ) -> Json<Value> {
        Json(json!({"id": id, "verbose": q.verbose, "actor": actor.kind()}))
    }

    /// Create an item
    ///
    /// The name must not be empty.
    #[utoipa::path(post, path = "/api/v1/test/items", operation_id = "test.create", tag = "test",
        request_body = NewItem, responses((status = 201, description = "Created")))]
    async fn create_item(Json(item): Json<NewItem>) -> Result<(StatusCode, Json<Value>), Error> {
        if item.name.is_empty() {
            return Err(Error::BadRequest {
                code: "empty_name",
                message: "name is empty".into(),
            });
        }
        Ok((StatusCode::CREATED, Json(json!({"name": item.name}))))
    }

    #[derive(OpenApi)]
    #[openapi(paths(get_item, create_item))]
    struct TestApi;

    /// Hidden while its module is disabled
    #[utoipa::path(get, path = "/api/v1/off/ping", operation_id = "off.ping", tag = "off",
        responses((status = 200, description = "pong")))]
    async fn off_ping() -> &'static str {
        "pong"
    }

    #[derive(OpenApi)]
    #[openapi(paths(off_ping))]
    struct OffApi;

    fn specs() -> Vec<ModuleSpec> {
        vec![
            ModuleSpec {
                id: "test",
                name: "Test",
                default_enabled: true,
                migrator: None,
                routes: |_| {
                    Router::new()
                        .route("/api/v1/test/items/{id}", get(get_item))
                        .route("/api/v1/test/items", post(create_item))
                },
                openapi: TestApi::openapi,
            },
            ModuleSpec {
                id: "off",
                name: "Off",
                default_enabled: false,
                migrator: None,
                routes: |_| Router::new().route("/api/v1/off/ping", get(off_ping)),
                openapi: OffApi::openapi,
            },
            omz_mcp::spec(),
        ]
    }

    fn key_authenticator<'a>(state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        if headers
            .get(header::AUTHORIZATION)
            .is_some_and(|v| v == "Bearer omz_k_test")
        {
            return Box::pin(ready(Ok(Actor::ApiKey {
                key_id: Uuid::nil(),
                owner: Uuid::nil(),
                scopes: vec!["admin".into()],
            })));
        }
        setup_authenticator(state, headers)
    }

    fn app() -> Router {
        router(AppState::new(Config::default(), specs(), key_authenticator).unwrap())
    }

    async fn rpc(
        app: &Router,
        auth: Option<&str>,
        method: &str,
        params: Value,
    ) -> (StatusCode, Value) {
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let mut request = Request::post("/mcp")
            .header(header::HOST, "203.0.113.7:7443")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-06-18");
        if let Some(auth) = auth {
            request = request.header(header::AUTHORIZATION, auth);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        let json = text
            .lines()
            .filter_map(|l| l.strip_prefix("data:"))
            .chain([text.as_str()])
            .find_map(|m| serde_json::from_str::<Value>(m.trim()).ok())
            .unwrap_or(Value::Null);
        (status, json)
    }

    async fn call_tool(app: &Router, name: &str, args: Value) -> Value {
        let (status, reply) = rpc(
            app,
            Some("Bearer omz_k_test"),
            "tools/call",
            json!({"name": name, "arguments": args}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        reply["result"].clone()
    }

    #[tokio::test]
    async fn openapi_json_merges_enabled_modules_only() {
        let response = app()
            .oneshot(
                Request::get("/api/openapi.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let spec: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap())
                .unwrap();
        let mut paths: Vec<&str> = spec["paths"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        paths.sort_unstable();
        assert_eq!(paths, ["/api/v1/test/items", "/api/v1/test/items/{id}"]);
        assert_eq!(spec["info"]["title"], json!("Omegastar Zero"));
        assert!(spec["components"]["schemas"]["NewItem"].is_object());
    }

    #[tokio::test]
    async fn mcp_tools_run_through_the_server_routes() {
        let app = app();
        let (status, _) = rpc(&app, None, "tools/list", json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let got = call_tool(&app, "test_get", json!({"id": "7"})).await;
        assert_eq!(
            got["structuredContent"],
            json!({"id": "7", "verbose": null, "actor": "api_key"})
        );
        let modules = call_tool(&app, "list_modules", json!({})).await;
        assert_eq!(
            modules["structuredContent"]["items"][1],
            json!({"id": "off", "name": "Off", "enabled": false, "kind": "built_in"})
        );
        let off = call_tool(
            &app,
            "api_request",
            json!({"method": "GET", "path": "/api/v1/off/ping"}),
        )
        .await;
        assert_eq!(
            off["structuredContent"]["error"]["code"],
            json!("module_disabled")
        );
    }

    #[tokio::test]
    async fn the_built_in_modules_describe_themselves_and_become_tools() {
        let state = AppState::new(Config::default(), modules::all(), key_authenticator).unwrap();
        let app = router(state);
        let response = app
            .clone()
            .oneshot(
                Request::get("/api/openapi.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let spec: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1 << 24).await.unwrap())
                .unwrap();
        assert!(spec["paths"]["/api/v1/people"]["get"].is_object());
        let (status, list) = rpc(&app, Some("Bearer omz_k_test"), "tools/list", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        let tools = list["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|t| t["name"] == json!("people_list")));
        assert!(
            list.to_string().len() < 4 << 20,
            "tools/list answer too big"
        );
    }
}
