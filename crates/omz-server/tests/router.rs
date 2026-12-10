#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::env;
    use std::fs;
    use std::future::ready;
    use std::path::PathBuf;
    use utoipa::openapi::OpenApi;

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::{HeaderMap, Method, Request, StatusCode, header};
    use axum::routing::get;
    use omz_core::auth::{AuthFuture, setup_authenticator};
    use omz_core::config::Secret;
    use omz_core::module::{ModuleSpec, ModuleState};
    use omz_core::{Actor, AppState, Authenticator, Config, Db, Mode};
    use omz_server::{boot, modules, router};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tower::ServiceExt;
    use uuid::Uuid;

    fn routes(state: AppState) -> Router {
        Router::new()
            .route("/api/v1/test/ping", get(|| async { "pong" }))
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

    /// Answers 200 for the Keycloak and Vaultwarden probes, and `zulip` for Zulip's `/health`.
    async fn services_stub(zulip: StatusCode) -> String {
        let stub = Router::new()
            .route("/kc/realms/master", get(|| async { "{}" }))
            .route("/vault/alive", get(|| async { "\"now\"" }))
            .route("/health", get(move || async move { zulip }));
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
        let body = ready_health(down).await;
        assert_eq!(body["mode"], json!("starting"));
        assert_eq!(
            body["services"],
            json!({"keycloak": "starting", "vaultwarden": "up", "zulip": "up"})
        );
        let body = ready_health(Config::default()).await;
        assert_eq!(body["mode"], json!("ready"));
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
            router(state),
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
    }
}
