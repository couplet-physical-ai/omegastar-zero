#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::env;
    use std::fs;
    use std::future::ready;
    use std::net::SocketAddr;
    use std::path::PathBuf;
    use utoipa::openapi::OpenApi;

    use axum::body::{Body, to_bytes};
    use axum::extract::ConnectInfo;
    use axum::http::{HeaderMap, Method, Request, StatusCode, header};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::auth::{AuthFuture, setup_authenticator};
    use omz_core::config::Secret;
    use omz_core::module::{ModuleSpec, ModuleState};
    use omz_core::{Actor, AppState, Authenticator, Config, Db, Mode};
    use omz_server::{boot, modules, router};
    use omz_setup::local_admin;
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tower::ServiceExt;
    use uuid::Uuid;

    #[derive(serde::Deserialize)]
    struct Named {
        #[expect(
            dead_code,
            reason = "only parsed, to make axum reject bodies without it"
        )]
        name: String,
    }

    fn routes(state: AppState) -> Router {
        Router::new()
            .route("/api/v1/test/ping", get(|| async { "pong" }))
            .route(
                "/api/v1/test/named",
                post(|Json(_named): Json<Named>| async { "ok" }),
            )
            .route(
                "/api/v1/test/plain",
                get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        "Failed to deserialize the JSON body, says upstream",
                    )
                }),
            )
            .route(
                "/api/v1/test/upstream",
                get(|| async { (StatusCode::BAD_REQUEST, "upstream says no") }),
            )
            .route(
                "/api/v1/test/whoami",
                get(|actor: Actor| async move { actor.kind() }),
            )
            .with_state(state)
    }

    fn off_routes(_state: AppState) -> Router {
        Router::new().route("/api/v1/off/ping", get(|| async { "pong" }))
    }

    fn specs() -> Vec<ModuleSpec> {
        vec![
            ModuleSpec {
                id: "test",
                name: "Test",
                default_enabled: true,
                migrator: None,
                routes,
                openapi: OpenApi::default,
            },
            ModuleSpec {
                id: "off",
                name: "Off",
                default_enabled: false,
                migrator: None,
                routes: off_routes,
                openapi: OpenApi::default,
            },
        ]
    }

    fn admin_authenticator<'a>(state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        if headers
            .get(header::AUTHORIZATION)
            .is_some_and(|v| v == "Bearer admin")
        {
            return Box::pin(ready(Ok(Actor::User {
                id: Uuid::nil(),
                email: "admin@example.com".into(),
                roles: vec!["admin".into()],
            })));
        }
        setup_authenticator(state, headers)
    }

    fn app_with(config: Config, authenticator: Authenticator) -> Router {
        router(AppState::new(config, specs(), authenticator).unwrap())
    }

    fn app(config: Config) -> Router {
        app_with(config, setup_authenticator)
    }

    async fn call(
        app: Router,
        method: Method,
        uri: &str,
        auth: Option<&str>,
    ) -> (StatusCode, Vec<u8>) {
        let mut request = Request::builder().method(method).uri(uri);
        if let Some(auth) = auth {
            request = request.header(header::AUTHORIZATION, auth);
        }
        let body = if uri.starts_with("/api/modules/") {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(r#"{"enabled":true}"#)
        } else {
            Body::empty()
        };
        let response = app.oneshot(request.body(body).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, bytes.to_vec())
    }

    async fn get_json(app: Router, uri: &str) -> (StatusCode, Value) {
        let (status, body) = call(app, Method::GET, uri, None).await;
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test]
    async fn healthz_reports_version_and_mode() {
        let (status, body) = get_json(app(Config::default()), "/healthz").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"ok": true, "version": env!("CARGO_PKG_VERSION"), "mode": "setup"})
        );
    }

    /// Answers 200 for the Keycloak and Vaultwarden probes,
    /// and `zulip` for Zulip's `/health` with `Host: localhost`. Another host gets 400, as from Zulip.
    async fn services_stub(zulip: StatusCode) -> String {
        let stub = Router::new()
            .route("/kc/health/ready", get(|| async { "{}" }))
            .route("/vault/alive", get(|| async { "\"now\"" }))
            .route(
                "/health",
                get(move |headers: HeaderMap| async move {
                    if headers
                        .get(header::HOST)
                        .is_some_and(|host| host == "localhost")
                    {
                        zulip
                    } else {
                        StatusCode::BAD_REQUEST
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
        base
    }

    async fn ready_health(config: Config) -> Value {
        let state = AppState::new(config, specs(), setup_authenticator).unwrap();
        state.set_mode(Mode::Ready);
        let (status, body) = get_json(router(state), "/healthz").await;
        assert_eq!(status, StatusCode::OK);
        body
    }

    #[tokio::test]
    async fn healthz_says_starting_until_every_service_answers() {
        for (answer, mode, zulip) in [
            (StatusCode::BAD_GATEWAY, "starting", "starting"),
            (StatusCode::OK, "ready", "up"),
        ] {
            let base = services_stub(answer).await;
            let mut config = Config::default();
            config.keycloak.url = Some(format!("{base}/kc"));
            config.runtime.keycloak_health_url = Some(format!("{base}/kc/health/ready"));
            config.vault.url = Some(format!("{base}/vault/"));
            config.zulip.url = Some(base);
            assert_eq!(
                ready_health(config).await,
                json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "mode": mode,
                    "services": {"keycloak": "up", "vaultwarden": "up", "zulip": zulip},
                })
            );
        }
        let mut down = Config::default();
        down.keycloak.url = Some("http://127.0.0.1:9/kc".into());
        down.runtime.keycloak_health_url = Some("http://127.0.0.1:9/kc/health/ready".into());
        let body = ready_health(down).await;
        assert_eq!(body["mode"], json!("starting"));
        assert_eq!(
            body["services"],
            json!({"keycloak": "starting", "vaultwarden": "up", "zulip": "up"})
        );
        let body = ready_health(Config::default()).await;
        assert_eq!(body["mode"], json!("ready"));
    }

    async fn send(
        app: Router,
        uri: &str,
        kind: Option<&str>,
        body: &str,
    ) -> (StatusCode, String, String) {
        let mut request = Request::builder().method(Method::POST).uri(uri);
        if let Some(kind) = kind {
            request = request.header(header::CONTENT_TYPE, kind);
        }
        let response = app
            .oneshot(request.body(Body::from(body.to_owned())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let kind = response
            .headers()
            .get(header::CONTENT_TYPE)
            .map(|v| v.to_str().unwrap().to_owned())
            .unwrap_or_default();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, kind, String::from_utf8(bytes.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn bad_request_bodies_answer_the_json_error_shape() {
        let json = Some("application/json");
        let (status, kind, body) =
            send(app(Config::default()), "/api/v1/test/named", json, "{}").await;
        assert_eq!(
            (status, kind.as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, "application/json")
        );
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["error"]["code"], json!("invalid_body"));
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap()
                .contains("missing field `name`"),
            "{body}"
        );
        assert_eq!(
            body["error"]["hint"],
            json!("Check the request against the API reference.")
        );
        let (status, _, body) =
            send(app(Config::default()), "/api/v1/test/named", json, "{nope").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["error"]["code"],
            json!("bad_request")
        );
        let (status, _, body) =
            send(app(Config::default()), "/api/v1/test/named", None, "{}").await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["error"]["code"],
            json!("unsupported_media_type")
        );
    }

    #[tokio::test]
    async fn other_plain_text_answers_pass_unchanged() {
        for uri in ["/api/v1/test/upstream", "/api/v1/test/ping"] {
            let (status, body) = call(app(Config::default()), Method::GET, uri, None).await;
            let text = String::from_utf8(body).unwrap();
            assert!(
                text == "upstream says no" || text == "pong",
                "{uri}: {status} {text}"
            );
        }
        let (status, body) = call(
            app(Config::default()),
            Method::GET,
            "/api/v1/test/plain",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(String::from_utf8(body).unwrap().starts_with("{\"error\""));
    }

    #[tokio::test]
    async fn modules_list_with_their_state() {
        let (status, body) = get_json(app(Config::default()), "/api/modules").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"items": [
                {"id": "test", "name": "Test", "enabled": true, "kind": "built_in"},
                {"id": "off", "name": "Off", "enabled": false, "kind": "built_in"},
            ], "next_cursor": null})
        );
    }

    #[tokio::test]
    async fn disabled_modules_answer_404() {
        let (status, body) = call(
            app(Config::default()),
            Method::GET,
            "/api/v1/test/ping",
            None,
        )
        .await;
        assert_eq!(
            (status, body.as_slice()),
            (StatusCode::OK, b"pong".as_slice())
        );
        let (status, body) = get_json(app(Config::default()), "/api/v1/off/ping").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"]["code"], json!("module_disabled"));
    }

    #[tokio::test]
    async fn the_authenticator_runs_on_every_request() {
        let config = Config {
            setup_token: Some(Secret::new("tok")),
            ..Config::default()
        };
        let (status, body) = call(
            app(config.clone()),
            Method::GET,
            "/api/v1/test/whoami",
            Some("Setup tok"),
        )
        .await;
        assert_eq!(
            (status, body.as_slice()),
            (StatusCode::OK, b"setup".as_slice())
        );
        let (status, body) = call(app(config), Method::GET, "/healthz", Some("Setup bad")).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], json!("unauthorized"));
    }

    #[tokio::test]
    async fn only_admins_toggle_modules() {
        let (status, _) = call(
            app(Config::default()),
            Method::PATCH,
            "/api/modules/off",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let admin = app_with(Config::default(), admin_authenticator);
        let (status, body) = call(
            admin,
            Method::PATCH,
            "/api/modules/off",
            Some("Bearer admin"),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    }

    #[tokio::test]
    async fn unknown_paths_answer_json_404_without_a_web_app() {
        for uri in ["/api/nope", "/people"] {
            let (status, body) = get_json(app(Config::default()), uri).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
            assert_eq!(body["error"]["message"], json!("route not found"), "{uri}");
        }
    }

    #[tokio::test]
    async fn the_web_app_falls_back_to_index_html() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("index.html"), "<html>shell</html>").unwrap();
        fs::write(dir.path().join("app.js"), "boot()").unwrap();
        let config = Config {
            web_dir: Some(PathBuf::from(dir.path())),
            ..Config::default()
        };
        for (uri, expected) in [
            ("/", "<html>shell</html>"),
            ("/app.js", "boot()"),
            ("/people/42", "<html>shell</html>"),
            ("/install", "<html>shell</html>"),
        ] {
            let (status, body) = call(app(config.clone()), Method::GET, uri, None).await;
            assert_eq!(status, StatusCode::OK, "{uri}");
            assert_eq!(String::from_utf8(body).unwrap(), expected, "{uri}");
        }
        let (status, _) = get_json(app(config), "/api/nope").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[test]
    fn built_in_module_ids_are_unique() {
        let all = modules::all();
        let ids: HashSet<&str> = all.iter().map(|spec| spec.id).collect();
        assert_eq!(ids.len(), all.len());
        assert!(ids.contains("people"));
    }

    #[tokio::test]
    async fn boot_without_a_database_stays_in_setup() {
        let state = boot(Config::default()).await.unwrap();
        assert_eq!(state.mode(), Mode::Setup);
        assert!(state.db().is_err());
        assert_eq!(state.module("docs").unwrap().state(), ModuleState::Disabled);
    }

    #[tokio::test]
    async fn boot_with_a_database_migrates_and_serves_module_toggles() {
        let Ok(url) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return;
        };
        let config = Config {
            database_url: Some(Secret::new(url.as_str())),
            ..Config::default()
        };
        let state = boot(config.clone()).await.unwrap();
        assert!(state.db().is_ok());

        let state = AppState::new(config, specs(), admin_authenticator).unwrap();
        let db = Db::connect(&url).await.unwrap();
        state.attach_db(db).await.unwrap();
        let (status, body) = call(
            router(state.clone()),
            Method::PATCH,
            "/api/modules/off",
            Some("Bearer admin"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            json!({"id": "off", "name": "Off", "enabled": true, "kind": "built_in"})
        );
        let (status, body) = call(
            router(state.clone()),
            Method::PATCH,
            "/api/modules/nope",
            Some("Bearer admin"),
        )
        .await;
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            (status, &body["error"]["message"]),
            (StatusCode::NOT_FOUND, &json!("module not found"))
        );
        service_modules_switch_like_built_in_ones(&state).await;
    }

    /// A service module row, as an install that failed at its deploy leaves it, switched off and listed.
    async fn service_modules_switch_like_built_in_ones(state: &AppState) {
        let id = format!(
            "zz{}",
            Uuid::now_v7().simple().to_string().get(20..).unwrap()
        );
        let manifest = json!({"id": id, "name": "Probe", "version": "1",
            "runtime": {"binary": "/nonexistent/probe"}});
        let pool = state.db().unwrap().pool();
        sqlx::query(
            "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, status) \
             VALUES ($1, 'Probe', '1', $2, '{\"kind\": \"inline\"}', \
             (SELECT COALESCE(max(port), 17000) + 1 FROM omz.services_modules), 'failed')",
        )
        .bind(&id)
        .bind(&manifest)
        .execute(pool)
        .await
        .unwrap();
        let uri = format!("/api/modules/{id}");
        let (status, body) = call(
            router(state.clone()),
            Method::PATCH,
            &uri,
            Some("Bearer admin"),
        )
        .await;
        let body: Value = serde_json::from_slice(&body).unwrap();
        sqlx::query("DELETE FROM omz.services_modules WHERE id = $1")
            .bind(&id)
            .execute(pool)
            .await
            .unwrap();
        assert_eq!(
            (status, body),
            (
                StatusCode::OK,
                json!({"id": id, "name": "Probe", "enabled": true, "kind": "service"})
            )
        );
    }

    #[tokio::test]
    async fn the_local_admin_token_from_the_loopback_is_local_root() {
        let dir = tempfile::tempdir().unwrap();
        local_admin::rotate(dir.path()).unwrap();
        let token = local_admin::read(dir.path()).unwrap();
        let config = Config {
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        let state = AppState::new(config, specs(), setup_authenticator).unwrap();
        let whoami = |peer: Option<&str>, auth: String| {
            let mut request = Request::get("/api/v1/test/whoami")
                .header(header::AUTHORIZATION, auth)
                .body(Body::empty())
                .unwrap();
            if let Some(peer) = peer {
                let addr: SocketAddr = peer.parse().unwrap();
                request.extensions_mut().insert(ConnectInfo(addr));
            }
            let app = router(state.clone());
            async move {
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
                (status, String::from_utf8_lossy(&body).into_owned())
            }
        };
        let local = format!("Local {token}");
        assert_eq!(
            whoami(Some("127.0.0.1:40000"), local.clone()).await,
            (StatusCode::OK, "local_root".to_owned())
        );
        assert_eq!(
            whoami(Some("203.0.113.7:40000"), local.clone()).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(whoami(None, local).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            whoami(Some("127.0.0.1:40000"), "Local nope".to_owned())
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
}
