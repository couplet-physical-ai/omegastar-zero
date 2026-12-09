#[cfg(test)]
mod tests {
    use std::future::ready;

    use axum::body::{Body, to_bytes};
    use axum::extract::{Path, Query, Request as Incoming, State};
    use axum::http::{HeaderMap, Request, StatusCode, header};
    use axum::middleware::{Next, from_fn_with_state};
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::auth::{AuthFuture, setup_authenticator};
    use omz_core::module::ModuleSpec;
    use omz_core::{Actor, AppState, Config, Error};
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

    /// A stand-in for the server's router: enabled modules, two registry routes and the auth layer.
    fn app() -> Router {
        let state = AppState::new(Config::default(), specs(), key_authenticator).unwrap();
        let mut api = Router::new()
            .route(
                "/api/modules",
                get(|| async { Json(json!({"items": [{"id": "test"}], "next_cursor": null})) }),
            )
            .route(
                "/api/me",
                get(|actor: Actor| async move { Json(json!({"kind": actor.kind()})) }),
            )
            .fallback(|| async { Error::NotFound { what: "route" } });
        for module in state.modules() {
            if module.state().is_enabled() {
                api = api.merge((module.spec().routes)(state.clone()));
            }
        }
        let auth = from_fn_with_state(state.clone(), authenticate);
        omz_mcp::routes(state, api.layer(auth.clone())).layer(auth)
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
    async fn openapi_merges_enabled_modules_only() {
        let state = AppState::new(Config::default(), specs(), key_authenticator).unwrap();
        let spec = serde_json::to_value(omz_mcp::openapi(&state).await).unwrap();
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
    async fn mcp_needs_credentials() {
        let (status, body) = rpc(&app(), None, "tools/list", json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["code"], json!("unauthorized"));
    }

    #[tokio::test]
    async fn tools_list_has_the_fixed_tools_and_one_per_operation() {
        let app = app();
        let (status, init) = rpc(
            &app,
            Some("Bearer omz_k_test"),
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{init}");
        assert_eq!(
            init["result"]["serverInfo"]["name"],
            json!("omegastar-zero")
        );

        let (_, list) = rpc(&app, Some("Bearer omz_k_test"), "tools/list", json!({})).await;
        let tools = list["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            [
                "whoami",
                "list_modules",
                "api_request",
                "test_create",
                "test_get"
            ]
        );
        let get = &tools[4];
        assert_eq!(
            get["description"],
            json!("Read one item\n\nGET /api/v1/test/items/{id}")
        );
        assert_eq!(get["inputSchema"]["required"], json!(["id"]));
        assert_eq!(
            get["inputSchema"]["properties"]["id"]["description"],
            json!("Item id")
        );
        assert_eq!(get["annotations"]["readOnlyHint"], json!(true));
        let create = &tools[3];
        assert_eq!(
            create["description"],
            json!("Create an item\n\nThe name must not be empty.\n\nPOST /api/v1/test/items")
        );
        assert_eq!(create["inputSchema"]["required"], json!(["body"]));
        assert_eq!(
            create["inputSchema"]["properties"]["body"]["properties"]["name"]["type"],
            json!("string")
        );
    }

    #[tokio::test]
    async fn tools_call_runs_the_operation_as_the_caller() {
        let app = app();
        let got = call_tool(&app, "test_get", json!({"id": "a b", "verbose": true})).await;
        assert_eq!(got["isError"], json!(false), "{got}");
        assert_eq!(
            got["structuredContent"],
            json!({"id": "a b", "verbose": true, "actor": "api_key"})
        );

        let created = call_tool(&app, "test_create", json!({"body": {"name": "x"}})).await;
        assert_eq!(created["structuredContent"], json!({"name": "x"}));

        let refused = call_tool(&app, "test_create", json!({"body": {"name": ""}})).await;
        assert_eq!(refused["isError"], json!(true));
        assert_eq!(
            refused["content"][0]["text"],
            json!(
                "400 empty_name: name is empty\nHint: Check the request against the API reference."
            )
        );
        assert_eq!(
            refused["structuredContent"]["error"]["code"],
            json!("empty_name")
        );

        let missing = call_tool(&app, "test_get", json!({})).await;
        assert_eq!(missing["isError"], json!(true));
        assert_eq!(
            missing["content"][0]["text"],
            json!("missing required argument `id`")
        );
    }

    #[tokio::test]
    async fn fixed_tools_reach_the_server_routes() {
        let app = app();
        let modules = call_tool(&app, "list_modules", json!({})).await;
        assert_eq!(
            modules["structuredContent"]["items"],
            json!([{"id": "test"}])
        );

        let raw = call_tool(
            &app,
            "api_request",
            json!({"method": "post", "path": "/api/v1/test/items", "body": {"name": "y"}}),
        )
        .await;
        assert_eq!(raw["structuredContent"], json!({"name": "y"}));

        let off = call_tool(
            &app,
            "api_request",
            json!({"method": "GET", "path": "/api/v1/off/ping"}),
        )
        .await;
        assert_eq!(off["isError"], json!(true));
        assert_eq!(
            off["content"][0]["text"],
            json!("404 not_found: route not found\nHint: Check the id or path.")
        );

        let bad = call_tool(&app, "api_request", json!({"method": "GET", "path": "api"})).await;
        assert_eq!(bad["content"][0]["text"], json!("`path` must start with /"));
        let incomplete = call_tool(&app, "api_request", json!({"path": "/x"})).await;
        assert_eq!(
            incomplete["content"][0]["text"],
            json!("`method` and `path` are required")
        );

        let me = call_tool(&app, "whoami", json!({})).await;
        assert_eq!(me["structuredContent"], json!({"kind": "api_key"}));
    }

    #[tokio::test]
    async fn unknown_tools_are_protocol_errors() {
        let (_, reply) = rpc(
            &app(),
            Some("Bearer omz_k_test"),
            "tools/call",
            json!({"name": "nope", "arguments": {}}),
        )
        .await;
        assert_eq!(reply["error"]["message"], json!("unknown tool nope"));
    }
}
