#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::future::ready;
    use std::io::{Cursor, Read, Write};
    use std::net::TcpListener as StdListener;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, SystemTime};

    use axum::extract::{Path as UrlPath, Query};
    use axum::http::{HeaderMap, StatusCode, header};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use axum_server::tls_rustls::RustlsConfig;
    use omz_core::auth::AuthFuture;
    use omz_core::crypto::crypto_provider;
    use omz_core::module::ModuleSpec;
    use omz_core::{Actor, AppState, Config, Error};
    use omz_profile::{PairingCode, fingerprint_of};
    use rcgen::CertifiedKey;
    use rustls::ServerConfig;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use serde::Deserialize;
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tokio::task::spawn_blocking;
    use utoipa::openapi::OpenApi as Spec;
    use utoipa::{OpenApi, ToSchema};
    use uuid::Uuid;
    use zip::write::SimpleFileOptions;
    use zip::{ZipArchive, ZipWriter};

    #[derive(Debug, Deserialize, ToSchema)]
    struct NewItem {
        name: String,
    }

    #[derive(Debug, Deserialize)]
    struct Verbosity {
        verbose: Option<bool>,
    }

    /// Read one item
    #[utoipa::path(get, path = "/api/v1/test/items/{id}", operation_id = "test.get", tag = "test",
        params(("id" = String, Path), ("verbose" = Option<bool>, Query)),
        responses((status = 200, description = "The item")))]
    async fn get_item(
        actor: Actor,
        UrlPath(id): UrlPath<String>,
        Query(q): Query<Verbosity>,
    ) -> Json<Value> {
        Json(json!({"id": id, "verbose": q.verbose, "actor": actor.kind()}))
    }

    /// Create an item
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

    /// The archive `zip_item` answers: one file holding bytes that are not UTF-8.
    fn archive() -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut out);
        zip.start_file("item.bin", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&[0xff, 0xfe, 0x00, 0x9c, 0x80, b'x'])
            .unwrap();
        zip.finish().unwrap();
        out.into_inner()
    }

    /// Download one item as a zip
    #[utoipa::path(get, path = "/api/v1/test/items/{id}/zip", operation_id = "test.zip", tag = "test",
        params(("id" = String, Path)), responses((status = 200, description = "The zip")))]
    async fn zip_item(
        UrlPath(_id): UrlPath<String>,
    ) -> ([(header::HeaderName, &'static str); 1], Vec<u8>) {
        ([(header::CONTENT_TYPE, "application/zip")], archive())
    }

    #[derive(OpenApi)]
    #[openapi(paths(get_item, create_item, zip_item))]
    struct TestApi;

    fn test_routes(_state: AppState) -> Router {
        Router::new()
            .route("/api/v1/test/items/{id}", get(get_item))
            .route("/api/v1/test/items/{id}/zip", get(zip_item))
            .route("/api/v1/test/items", post(create_item))
    }

    fn require(actor: &Actor, kind: &str) -> Result<(), Error> {
        if actor.kind() == kind {
            Ok(())
        } else {
            Err(Error::Unauthorized)
        }
    }

    /// Polls of `/api/setup/state` per setup token, so each test follows its own server story.
    static POLLS: Mutex<BTreeMap<String, u64>> = Mutex::new(BTreeMap::new());

    fn running(progress: u64) -> Value {
        json!({
            "phase": "images",
            "steps": [{"id": "images", "label": "Download images", "status": "running", "progress": progress, "detail": ""}],
            "needs": null,
            "done": false
        })
    }

    /// Token `slow…` runs once and then waits for the database; `stuck` never settles;
    /// anything else waits for the database right away.
    async fn setup_state(actor: Actor, headers: HeaderMap) -> Result<Json<Value>, Error> {
        require(&actor, "setup")?;
        let token = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Setup "))
            .unwrap_or_default()
            .to_owned();
        let polls = {
            let mut all = POLLS.lock().unwrap();
            let count = all.entry(token.clone()).or_insert(0);
            *count += 1;
            *count
        };
        let waiting = json!({
            "phase": "database",
            "steps": [
                {"id": "images", "label": "Download images", "status": "done", "progress": 100, "detail": ""},
                {"id": "db", "label": "Database", "status": "pending", "progress": 0, "detail": ""}
            ],
            "needs": "database",
            "done": false
        });
        Ok(Json(match token.as_str() {
            "stuck" => running(polls),
            t if t.starts_with("slow") && polls == 1 => running(10),
            _ => waiting,
        }))
    }

    async fn setup_echo(actor: Actor, Json(body): Json<Value>) -> Result<Json<Value>, Error> {
        require(&actor, "setup")?;
        Ok(Json(json!({"received": body})))
    }

    async fn setup_admin(actor: Actor, Json(body): Json<Value>) -> Result<Json<Value>, Error> {
        require(&actor, "setup")?;
        assert_eq!(
            body,
            json!({"name": "Ada", "email": "ada@example.com", "password": "pw"})
        );
        Ok(Json(
            json!({"api_key": "omz_k_test", "session": "omz_s_sess"}),
        ))
    }

    async fn login(Json(body): Json<Value>) -> Result<Json<Value>, Error> {
        if body == json!({"email": "ada@example.com", "password": "pw"}) {
            Ok(Json(json!({"session": "omz_s_sess", "user": {}})))
        } else {
            Err(Error::Unauthorized)
        }
    }

    async fn create_key(
        actor: Actor,
        Json(body): Json<Value>,
    ) -> Result<(StatusCode, Json<Value>), Error> {
        require(&actor, "user")?;
        assert_eq!(body, json!({"name": "omzero 127.0.0.1"}));
        Ok((
            StatusCode::CREATED,
            Json(json!({"id": Uuid::nil(), "token": "omz_k_test"})),
        ))
    }

    fn platform_routes(_state: AppState) -> Router {
        Router::new()
            .route("/api/setup/state", get(setup_state))
            .route("/api/setup/database", post(setup_echo))
            .route("/api/setup/domain", post(setup_echo))
            .route("/api/setup/sso", post(setup_echo))
            .route("/api/setup/admin", post(setup_admin))
            .route("/api/auth/login", post(login))
            .route("/api/keys", post(create_key))
    }

    fn specs() -> Vec<ModuleSpec> {
        vec![
            ModuleSpec {
                id: "test",
                name: "Test",
                default_enabled: true,
                migrator: None,
                routes: test_routes,
                openapi: TestApi::openapi,
            },
            ModuleSpec {
                id: "fake",
                name: "Fake setup and identity",
                default_enabled: true,
                migrator: None,
                routes: platform_routes,
                openapi: Spec::default,
            },
            omz_mcp::spec(),
        ]
    }

    fn authenticate<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        let actor = match headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            None => Ok(Actor::Anonymous),
            Some("Bearer omz_k_test") => Ok(Actor::ApiKey {
                key_id: Uuid::nil(),
                owner: Uuid::nil(),
                scopes: vec!["admin".into()],
            }),
            Some("Bearer omz_s_sess") => Ok(Actor::User {
                id: Uuid::nil(),
                email: "ada@example.com".into(),
                roles: vec!["admin".into()],
            }),
            Some(value) if value.starts_with("Setup ") => Ok(Actor::Setup),
            Some(_) => Err(Error::Unauthorized),
        };
        Box::pin(ready(actor))
    }

    /// The server in this process on plain HTTP, and a home directory for the command.
    struct Fixture {
        url: String,
        home: tempfile::TempDir,
    }

    async fn fixture() -> Fixture {
        let state = AppState::new(Config::default(), specs(), authenticate).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, omz_server::router(state))
                .await
                .unwrap();
        });
        Fixture {
            url,
            home: tempfile::tempdir().unwrap(),
        }
    }

    /// The same server over TLS with a fresh self-signed certificate, as a pairing code.
    fn tls_server(token: &str) -> String {
        let state = AppState::new(Config::default(), specs(), authenticate).unwrap();
        let CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let der = CertificateDer::from(cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let config = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![der.clone()], key)
            .unwrap();
        let listener = StdListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let tls = RustlsConfig::from_config(Arc::new(config));
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .serve(omz_server::router(state).into_make_service())
                .await
                .unwrap();
        });
        PairingCode {
            version: 1,
            hosts: vec!["127.0.0.2".into(), "127.0.0.1".into()],
            port,
            token: token.into(),
            fingerprint: fingerprint_of(&der),
        }
        .encode()
        .unwrap()
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Env {
        Key,
        BadKey,
        File,
    }

    impl Fixture {
        fn profiles(&self) -> PathBuf {
            self.home.path().join("config/omegastar-zero/profiles.toml")
        }

        fn setup_profile(&self, token: &str) {
            fs::create_dir_all(self.profiles().parent().unwrap()).unwrap();
            fs::write(
                self.profiles(),
                format!(
                    "current = \"vm\"\n[profiles.vm]\nurl = \"{}\"\nsetup_token = \"{token}\"\n",
                    self.url
                ),
            )
            .unwrap();
        }

        fn cache(&self) -> PathBuf {
            let port = self.url.rsplit(':').next().unwrap();
            self.home.path().join(format!(
                "cache/omegastar-zero/openapi-127.0.0.1_{port}.json"
            ))
        }

        /// Renames `test.get` to `test.cached` and hides `test.create` in the cached spec.
        fn doctor_cache(&self) {
            let text = fs::read_to_string(self.cache()).unwrap();
            let changed = text
                .replace("\"test.get\"", "\"test.cached\"")
                .replace("\"test.create\"", "\"test.gone\"");
            assert_ne!(changed, text);
            fs::write(self.cache(), changed).unwrap();
        }

        async fn run(&self, args: &[&str], env: Env, stdin: Option<&str>) -> Output {
            let mut command = Command::new(env!("CARGO_BIN_EXE_omzero"));
            command
                .args(args)
                .env("HOME", self.home.path())
                .env("XDG_CONFIG_HOME", self.home.path().join("config"))
                .env("XDG_CACHE_HOME", self.home.path().join("cache"))
                .env_remove("OMZ_PROFILE")
                .env_remove("OMZ_FINGERPRINT")
                .env_remove("OMZ_PASSWORD")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            match env {
                Env::Key => command
                    .env("OMZ_URL", &self.url)
                    .env("OMZ_API_KEY", "omz_k_test"),
                Env::BadKey => command
                    .env("OMZ_URL", &self.url)
                    .env("OMZ_API_KEY", "omz_k_bad"),
                Env::File => command.env_remove("OMZ_URL").env_remove("OMZ_API_KEY"),
            };
            let input = stdin.unwrap_or_default().to_owned();
            spawn_blocking(move || {
                let mut child = command.spawn().unwrap();
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(input.as_bytes())
                    .unwrap();
                child.wait_with_output().unwrap()
            })
            .await
            .unwrap()
        }
    }

    fn out(output: &Output) -> String {
        String::from_utf8(output.stdout.clone()).unwrap()
    }

    fn err(output: &Output) -> String {
        String::from_utf8(output.stderr.clone()).unwrap()
    }

    #[tokio::test]
    async fn generated_commands_call_the_api() {
        let f = fixture().await;
        let json = f
            .run(
                &["test", "get", "a b", "--verbose", "true", "--json"],
                Env::Key,
                None,
            )
            .await;
        assert!(json.status.success(), "{}", err(&json));
        let value: Value = serde_json::from_str(&out(&json)).unwrap();
        assert_eq!(
            value,
            json!({"id": "a b", "verbose": true, "actor": "api_key"})
        );
        let port = f.url.rsplit(':').next().unwrap();
        let cache = f.home.path().join(format!(
            "cache/omegastar-zero/openapi-127.0.0.1_{port}.json"
        ));
        let cached: Value = serde_json::from_slice(&fs::read(&cache).unwrap()).unwrap();
        assert!(cached["paths"]["/api/v1/test/items"].is_object());

        let human = f.run(&["test", "get", "7"], Env::Key, None).await;
        assert_eq!(out(&human), "actor    api_key\nid       7\nverbose\n");

        let created = f
            .run(
                &["--json", "test", "create", "--data", r#"{"name":"x"}"#],
                Env::Key,
                None,
            )
            .await;
        assert_eq!(out(&created).trim(), "{\n  \"name\": \"x\"\n}");
    }

    #[tokio::test]
    async fn api_errors_exit_1_and_usage_errors_exit_2() {
        let f = fixture().await;
        let refused = f
            .run(
                &["test", "create", "--data", r#"{"name":""}"#],
                Env::Key,
                None,
            )
            .await;
        assert_eq!(refused.status.code(), Some(1));
        assert_eq!(
            err(&refused),
            "error: 400 empty_name: name is empty\nhint: Check the request against the API reference.\n"
        );
        let unknown = f.run(&["test", "nope"], Env::Key, None).await;
        assert_eq!(unknown.status.code(), Some(2));
        assert!(err(&unknown).contains("test get"), "{}", err(&unknown));
        let missing = f.run(&["test", "get"], Env::Key, None).await;
        assert_eq!(missing.status.code(), Some(2));
        assert!(
            err(&missing).contains("missing required argument `id`"),
            "{}",
            err(&missing)
        );
        let no_server = f
            .run(&["api", "GET", "/api/modules"], Env::File, None)
            .await;
        assert_eq!(no_server.status.code(), Some(1));
        assert!(
            err(&no_server).contains("no server configured"),
            "{}",
            err(&no_server)
        );
    }

    #[tokio::test]
    async fn generated_commands_explain_themselves() {
        let f = fixture().await;
        let group = f.run(&["test", "--help"], Env::Key, None).await;
        assert!(group.status.success(), "{}", err(&group));
        assert!(out(&group).contains("  test get"), "{}", out(&group));
        assert!(out(&group).contains("  test create"), "{}", out(&group));
        let one = f.run(&["test", "get", "-h"], Env::Key, None).await;
        assert!(one.status.success(), "{}", err(&one));
        assert_eq!(
            out(&one),
            "test get <id>\n  Read one item\n  GET /api/v1/test/items/{id}\n  --verbose <boolean>\n"
        );
        let create = f.run(&["test", "create", "--help"], Env::Key, None).await;
        assert!(
            out(&create).contains("--data <json or @file> (required)  the request body"),
            "{}",
            out(&create)
        );
    }

    #[tokio::test]
    async fn a_zip_answer_reaches_stdout_byte_for_byte() {
        let f = fixture().await;
        let generated = f.run(&["test", "zip", "7"], Env::Key, None).await;
        assert!(generated.status.success(), "{}", err(&generated));
        assert_eq!(generated.stdout, archive());
        let raw = f
            .run(&["api", "GET", "/api/v1/test/items/7/zip"], Env::Key, None)
            .await;
        assert!(raw.status.success(), "{}", err(&raw));
        assert_eq!(raw.stdout, archive());
        let mut opened = ZipArchive::new(Cursor::new(generated.stdout)).unwrap();
        let mut inner = Vec::new();
        opened
            .by_name("item.bin")
            .unwrap()
            .read_to_end(&mut inner)
            .unwrap();
        assert_eq!(inner, [0xff, 0xfe, 0x00, 0x9c, 0x80, b'x']);
    }

    #[tokio::test]
    async fn api_sends_any_request() {
        let f = fixture().await;
        let modules = f
            .run(&["api", "GET", "/api/modules", "--json"], Env::Key, None)
            .await;
        let value: Value = serde_json::from_str(&out(&modules)).unwrap();
        assert_eq!(value["items"][0]["id"], json!("test"));
        let body = f.home.path().join("body.json");
        fs::write(&body, r#"{"name":"from file"}"#).unwrap();
        let data = format!("@{}", body.display());
        let created = f
            .run(
                &["api", "post", "/api/v1/test/items", "--data", &data],
                Env::Key,
                None,
            )
            .await;
        assert_eq!(out(&created), "name  from file\n");
        let bad = f.run(&["api", "GE T", "/x"], Env::Key, None).await;
        assert_eq!(bad.status.code(), Some(2));
    }

    #[tokio::test]
    async fn mcp_bridges_stdio_to_the_server() {
        let f = fixture().await;
        let input = [
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "test_get", "arguments": {"id": "9"}}}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let output = f
            .run(
                &["mcp"],
                Env::Key,
                Some(&format!(
                    "{input}\n{}\nnot json\n",
                    json!({"jsonrpc": "2.0", "id": 78, "error": {"code": 1, "message": "x"}})
                )),
            )
            .await;
        assert!(output.status.success(), "{}", err(&output));
        let replies: Vec<Value> = out(&output)
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(replies.len(), 4, "{replies:?}");
        assert_eq!(
            replies[0]["result"]["serverInfo"]["name"],
            json!("omegastar-zero")
        );
        let names: Vec<&str> = replies[1]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "whoami",
                "list_modules",
                "api_request",
                "test_create",
                "test_get",
                "test_zip"
            ]
        );
        assert_eq!(
            replies[2]["result"]["structuredContent"],
            json!({"id": "9", "verbose": null, "actor": "api_key"})
        );
        assert_eq!(replies[3]["error"]["code"], json!(-32700));
    }

    #[tokio::test]
    async fn mcp_reports_transport_failures_as_errors() {
        let f = fixture().await;
        let answer = json!({"jsonrpc": "2.0", "id": 9, "result": {}});
        let request = json!({"jsonrpc": "2.0", "id": 5, "method": "tools/list"});
        let output = f
            .run(
                &["mcp"],
                Env::BadKey,
                Some(&format!("{answer}\n\n{request}\n")),
            )
            .await;
        let reply: Value = serde_json::from_str(out(&output).trim()).unwrap();
        assert_eq!(reply["id"], json!(5));
        assert_eq!(reply["error"]["code"], json!(-32603));
        assert!(
            reply["error"]["message"].as_str().unwrap().contains("401"),
            "{reply}"
        );
    }

    fn read_profiles(path: &Path) -> Value {
        let text = fs::read_to_string(path).unwrap();
        let toml: toml::Table = text.parse().unwrap();
        serde_json::to_value(toml).unwrap()
    }

    #[tokio::test]
    async fn login_saves_a_profile_with_a_new_key() {
        let f = fixture().await;
        let login = f
            .run(
                &[
                    "login",
                    "--url",
                    &f.url,
                    "--email",
                    "ada@example.com",
                    "--password",
                    "pw",
                ],
                Env::File,
                None,
            )
            .await;
        assert!(login.status.success(), "{}", err(&login));
        let saved = read_profiles(&f.profiles());
        assert_eq!(saved["current"], json!("127.0.0.1"));
        assert_eq!(
            saved["profiles"]["127.0.0.1"]["api_key"],
            json!("omz_k_test")
        );
        assert_eq!(
            saved["profiles"]["127.0.0.1"]["session"],
            json!("omz_s_sess")
        );

        let me = f
            .run(&["test", "get", "1", "--json"], Env::File, None)
            .await;
        assert!(out(&me).contains("\"api_key\""), "{}", err(&me));

        let wrong = f
            .run(
                &[
                    "login",
                    "--url",
                    &f.url,
                    "--email",
                    "ada@example.com",
                    "--password",
                    "no",
                ],
                Env::File,
                None,
            )
            .await;
        assert_eq!(wrong.status.code(), Some(1));
        assert!(err(&wrong).contains("401 unauthorized"), "{}", err(&wrong));
    }

    #[tokio::test]
    async fn profile_commands_manage_the_file() {
        let f = fixture().await;
        for name in ["one", "two"] {
            let login = f
                .run(
                    &[
                        "login",
                        "--url",
                        &f.url,
                        "--email",
                        "ada@example.com",
                        "--password",
                        "pw",
                        "--profile",
                        name,
                    ],
                    Env::File,
                    None,
                )
                .await;
            assert!(login.status.success(), "{}", err(&login));
        }
        let list = f.run(&["profile", "list"], Env::File, None).await;
        assert_eq!(
            out(&list),
            format!(
                "  one                  {0}\n* two                  {0}\n",
                f.url
            )
        );
        let used = f.run(&["profile", "use", "one"], Env::File, None).await;
        assert!(used.status.success());
        let show = f.run(&["profile", "show"], Env::File, None).await;
        assert_eq!(
            out(&show),
            format!(
                "name         one\nurl          {}\nfingerprint  \napi_key      omz_k_test…\nsession      omz_s_sess…\nsetup_token  \n",
                f.url
            )
        );
        let removed = f.run(&["profile", "remove", "one"], Env::File, None).await;
        assert!(removed.status.success());
        let saved = read_profiles(&f.profiles());
        assert_eq!(saved.get("current"), None);
        assert!(saved["profiles"].get("one").is_none());
        for args in [
            ["profile", "use", "nope"],
            ["profile", "show", "nope"],
            ["profile", "remove", "nope"],
        ] {
            assert_eq!(
                f.run(&args, Env::File, None).await.status.code(),
                Some(2),
                "{args:?}"
            );
        }
    }

    #[tokio::test]
    async fn mcp_config_names_the_profile() {
        let f = fixture().await;
        let config = f.run(&["mcp", "config"], Env::Key, None).await;
        let text = out(&config);
        assert!(
            text.contains("\"args\": [\n        \"mcp\"\n      ]"),
            "{text}"
        );
        assert!(text.contains("\"OMZ_PROFILE\": \"default\""), "{text}");
        assert!(
            text.contains(&format!("\"url\": \"{}/mcp\"", f.url)),
            "{text}"
        );
        assert!(
            text.contains(
                "claude mcp add omegastar-zero-127-0-0-1 --env OMZ_PROFILE=default -- omzero mcp"
            ),
            "{text}"
        );
    }

    #[tokio::test]
    async fn setup_commands_drive_the_setup_api() {
        let f = fixture().await;
        f.setup_profile("tok");
        let status = f
            .run(
                &["setup", "status", "--wait", "--timeout", "5"],
                Env::File,
                None,
            )
            .await;
        assert_eq!(
            out(&status),
            "Setup 50%, waiting for: database (omzero setup database …)\n \
             ✓ Download images              100%\n \
             · Database                       0%\n"
        );
        let cases: [(&[&str], Value); 4] = [
            (
                &["setup", "database", "postgres://u@db/x"],
                json!({"url": "postgres://u@db/x"}),
            ),
            (&["setup", "domain", "--skip"], json!({"domain": null})),
            (
                &["setup", "domain", "work.example.com"],
                json!({"domain": "work.example.com"}),
            ),
            (
                &[
                    "setup",
                    "sso",
                    "--google-client-id",
                    "id",
                    "--google-client-secret",
                    "s",
                ],
                json!({"google": {"client_id": "id", "client_secret": "s"}}),
            ),
        ];
        for (args, sent) in cases {
            let mut args = args.to_vec();
            args.push("--json");
            let answer = f.run(&args, Env::File, None).await;
            assert!(answer.status.success(), "{args:?}: {}", err(&answer));
            let value: Value = serde_json::from_str(&out(&answer)).unwrap();
            assert_eq!(value, json!({"received": sent}), "{args:?}");
        }
        let skip = f.run(&["setup", "sso", "--skip"], Env::File, None).await;
        assert_eq!(out(&skip), "ok\n");
        let admin = f
            .run(
                &[
                    "setup",
                    "admin",
                    "--name",
                    "Ada",
                    "--email",
                    "ada@example.com",
                    "--password",
                    "pw",
                ],
                Env::File,
                None,
            )
            .await;
        assert!(admin.status.success(), "{}", err(&admin));
        let saved = read_profiles(&f.profiles());
        assert_eq!(saved["profiles"]["vm"]["api_key"], json!("omz_k_test"));
        assert_eq!(saved["profiles"]["vm"]["session"], json!("omz_s_sess"));
        assert_eq!(saved["profiles"]["vm"].get("setup_token"), None);
        let after = f.run(&["setup", "status"], Env::File, None).await;
        assert_eq!(after.status.code(), Some(1));
    }

    #[tokio::test]
    async fn setup_pair_rejects_bad_codes() {
        let f = fixture().await;
        let bad = f.run(&["setup", "pair", "OMZ9-abc"], Env::File, None).await;
        assert_eq!(bad.status.code(), Some(2));
        assert!(err(&bad).contains("OMZ1-"), "{}", err(&bad));
    }

    #[tokio::test]
    async fn login_keeps_a_given_fingerprint() {
        let f = fixture().await;
        let pin = "ab".repeat(32);
        for (name, fingerprint) in [("blank", ""), ("pinned", pin.as_str())] {
            let login = f
                .run(
                    &[
                        "login",
                        "--url",
                        &f.url,
                        "--email",
                        "ada@example.com",
                        "--password",
                        "pw",
                        "--profile",
                        name,
                        "--fingerprint",
                        fingerprint,
                    ],
                    Env::File,
                    None,
                )
                .await;
            assert!(login.status.success(), "{}", err(&login));
        }
        let saved = read_profiles(&f.profiles());
        assert_eq!(saved["profiles"]["blank"].get("fingerprint"), None);
        assert_eq!(saved["profiles"]["pinned"]["fingerprint"], json!(pin));
    }

    #[tokio::test]
    async fn login_by_url_shows_the_certificate_and_pins_it_once_trusted() {
        let f = fixture().await;
        let code: PairingCode = tls_server("tok").parse().unwrap();
        let url = format!("https://127.0.0.1:{}", code.port);
        let args = |extra: &[&str]| {
            let mut all = vec![
                "login".to_owned(),
                url.clone(),
                "--email".into(),
                "ada@example.com".into(),
                "--password".into(),
                "pw".into(),
            ];
            all.extend(extra.iter().map(|word| (*word).to_owned()));
            all
        };
        let refused = f
            .run(
                &args(&[]).iter().map(String::as_str).collect::<Vec<_>>(),
                Env::File,
                None,
            )
            .await;
        assert_eq!(refused.status.code(), Some(2), "{}", err(&refused));
        let shown = code
            .fingerprint
            .as_bytes()
            .chunks(2)
            .map(|pair| String::from_utf8_lossy(pair).to_uppercase())
            .collect::<Vec<_>>()
            .join(":");
        assert!(
            err(&refused).contains(&format!("SHA-256 fingerprint: {shown}")),
            "{}",
            err(&refused)
        );
        assert!(err(&refused).contains("pass --yes"), "{}", err(&refused));
        assert!(!f.profiles().exists());

        let trusted = f
            .run(
                &args(&["--yes"])
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
                Env::File,
                None,
            )
            .await;
        assert!(trusted.status.success(), "{}", err(&trusted));
        let saved = read_profiles(&f.profiles());
        assert_eq!(saved["profiles"]["127.0.0.1"]["url"], json!(url));
        assert_eq!(
            saved["profiles"]["127.0.0.1"]["fingerprint"],
            json!(code.fingerprint)
        );
        assert_eq!(
            saved["profiles"]["127.0.0.1"]["api_key"],
            json!("omz_k_test")
        );

        let wrong_pin = f
            .run(
                &args(&["--fingerprint", &"00".repeat(32), "--profile", "x"])
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
                Env::File,
                None,
            )
            .await;
        assert_eq!(wrong_pin.status.code(), Some(1), "{}", err(&wrong_pin));
    }

    #[tokio::test]
    async fn login_with_a_pairing_code_pins_its_certificate() {
        let f = fixture().await;
        let text = tls_server("tok");
        let code: PairingCode = text.parse().unwrap();
        let login = f
            .run(
                &[
                    "login",
                    &text,
                    "--email",
                    "ada@example.com",
                    "--password",
                    "pw",
                ],
                Env::File,
                None,
            )
            .await;
        assert!(login.status.success(), "{}", err(&login));
        let saved = read_profiles(&f.profiles());
        let profile = &saved["profiles"]["127.0.0.1"];
        assert_eq!(
            profile["url"],
            json!(format!("https://127.0.0.1:{}", code.port))
        );
        assert_eq!(profile["fingerprint"], json!(code.fingerprint));
        let bad = f
            .run(
                &["login", "OMZ1-!!", "--email", "a@b.c", "--password", "pw"],
                Env::File,
                None,
            )
            .await;
        assert_eq!(bad.status.code(), Some(2), "{}", err(&bad));
        let none = f
            .run(
                &["login", "--email", "a@b.c", "--password", "pw"],
                Env::File,
                None,
            )
            .await;
        assert_eq!(none.status.code(), Some(2), "{}", err(&none));
    }

    #[tokio::test]
    async fn setup_pair_saves_the_pinned_server() {
        let f = fixture().await;
        let code = tls_server("tok");
        let paired = f.run(&["setup", "pair", &code], Env::File, None).await;
        assert!(paired.status.success(), "{}", err(&paired));
        let saved = read_profiles(&f.profiles());
        let profile = &saved["profiles"]["127.0.0.1"];
        let decoded: PairingCode = code.parse().unwrap();
        assert_eq!(
            profile["url"],
            json!(format!("https://127.0.0.1:{}", decoded.port))
        );
        assert_eq!(profile["fingerprint"], json!(decoded.fingerprint));
        assert_eq!(profile["setup_token"], json!("tok"));
        let status = f.run(&["setup", "status"], Env::File, None).await;
        assert!(
            out(&status).starts_with("Setup 50%, waiting for: database"),
            "{}",
            err(&status)
        );
    }

    #[tokio::test]
    async fn setup_status_follows_the_server_until_it_needs_input() {
        let f = fixture().await;
        f.setup_profile("slow-once");
        let once = f.run(&["setup", "status"], Env::File, None).await;
        assert_eq!(
            out(&once),
            "Setup 10%\n … Download images               10%\n"
        );
        f.setup_profile("slow-wait");
        let waited = f
            .run(
                &["setup", "status", "--wait", "--timeout", "30"],
                Env::File,
                None,
            )
            .await;
        assert!(waited.status.success(), "{}", err(&waited));
        let text = out(&waited);
        assert!(text.starts_with("Setup 10%\n"), "{text}");
        assert!(
            text.contains("\nSetup 50%, waiting for: database"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn setup_status_gives_up_after_its_timeout() {
        let f = fixture().await;
        f.setup_profile("stuck");
        let stuck = f
            .run(
                &["setup", "status", "--wait", "--timeout", "1"],
                Env::File,
                None,
            )
            .await;
        assert_eq!(stuck.status.code(), Some(1));
        assert_eq!(
            out(&stuck),
            "Setup 1%\n … Download images                1%\nSetup 2%\n … Download images                2%\n"
        );
        assert!(
            err(&stuck).contains("did not settle within 1 seconds"),
            "{}",
            err(&stuck)
        );
    }

    #[tokio::test]
    async fn the_cached_spec_is_used_until_stale_or_refreshed() {
        let f = fixture().await;
        assert!(
            f.run(&["test", "get", "1"], Env::Key, None)
                .await
                .status
                .success()
        );
        f.doctor_cache();
        let cached = f
            .run(&["test", "cached", "1", "--json"], Env::Key, None)
            .await;
        assert!(cached.status.success(), "{}", err(&cached));

        let missing = f
            .run(
                &["test", "create", "--data", r#"{"name":"n"}"#],
                Env::Key,
                None,
            )
            .await;
        assert!(missing.status.success(), "{}", err(&missing));
        let gone = f.run(&["test", "cached", "1"], Env::Key, None).await;
        assert_eq!(gone.status.code(), Some(2));

        f.doctor_cache();
        let refreshed = f
            .run(&["test", "cached", "1", "--refresh"], Env::Key, None)
            .await;
        assert_eq!(refreshed.status.code(), Some(2));

        f.doctor_cache();
        let old = SystemTime::now() - Duration::from_secs(7200);
        fs::File::options()
            .write(true)
            .open(f.cache())
            .unwrap()
            .set_modified(old)
            .unwrap();
        let stale = f.run(&["test", "cached", "1"], Env::Key, None).await;
        assert_eq!(stale.status.code(), Some(2));
    }

    #[tokio::test]
    async fn mcp_uses_the_setup_token_before_setup_completes() {
        let f = fixture().await;
        f.setup_profile("tok");
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "api_request", "arguments": {"method": "GET", "path": "/api/setup/state"}
        }});
        let output = f.run(&["mcp"], Env::File, Some(&format!("{call}\n"))).await;
        let reply: Value = serde_json::from_str(out(&output).trim()).unwrap();
        assert_eq!(
            reply["result"]["structuredContent"]["needs"],
            json!("database"),
            "{reply}"
        );
    }
}
