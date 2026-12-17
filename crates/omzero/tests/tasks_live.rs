//! Tasks end to end against a real task engine, Kaneo, which the runtime starts on K3s.
//! Two people work over the CLI and over `omzero mcp`.
//! Each change must be recorded as the person who made it.
//! The member is refused the admin operations.
//! An @mention in a comment reaches the person it names through the engine's webhook, as a notification.
//!
//! It runs as root on a K3s node when `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS` are set,
//! and skips otherwise. The database URL must name an address the engine's pod reaches.
//! `OMZ_TEST_TASKS_DAEMON_ADDRESS` is this machine's address as the pods reach it,
//! where the engine sends its webhooks. Settings, with their defaults:
//!
//! - `OMZ_TEST_TASKS_NAME`: the engine's service, `omz-test-tasks`, in the namespace `omz`.
//! - `OMZ_TEST_TASKS_PORT`: its port, 17645.
//! - `OMZ_TEST_TASKS_DB`: the prefix of the two databases it makes, `omz_t_tasks`.
//!
//! The engine reaches PostgreSQL over TLS as the server's own engine would, with the TLS mode the server
//! derives for node-postgres from its own connection (`EngineTls`), so a PostgreSQL with TLS on proves it.
//!
//! It removes the engine's Deployment, Service and Secret and both databases at the end.

#[cfg(test)]
mod tests {
    use std::env;
    use std::future::{Future, ready};
    use std::io::Write;
    use std::panic::resume_unwind;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output, Stdio};
    use std::str::FromStr;
    use std::time::Duration;

    use axum::Json;
    use axum::http::{HeaderMap, header};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use omz_core::auth::AuthFuture;
    use omz_core::config::Secret;
    use omz_core::crypto::install_crypto_provider;
    use omz_core::module::{self, ModuleState};
    use omz_core::{Actor, AppState, Config, Db, Error, Mode, settings};
    use omz_mentions::hooks as mentions;
    use omz_runtime::{Backend, Policy, Runtime};
    use omz_services::engines::{self, EngineTls, Wire};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use tokio::task::spawn_blocking;
    use tokio::time::sleep;
    use uuid::Uuid;

    const MEMBER: Uuid = Uuid::from_u128(0x5a3);
    const ADMIN: Uuid = Uuid::from_u128(0xada);
    const MEMBER_KEY: &str = "omz_k_member";
    const ADMIN_KEY: &str = "omz_k_admin";
    const MEMBER_SCOPES: [&str; 5] = [
        "people:read",
        "notify:read",
        "notify:write",
        "tasks:read",
        "tasks:write",
    ];
    const ADMIN_SCOPES: [&str; 4] = ["people:read", "notify:read", "notify:write", "tasks:admin"];

    /// The two people's API keys, as the identity module would resolve them.
    fn authenticate<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        let key = |owner, scopes: &[&str]| {
            Ok(Actor::ApiKey {
                key_id: owner,
                owner,
                scopes: scopes.iter().map(|scope| (*scope).to_owned()).collect(),
            })
        };
        let actor = match headers.get(header::AUTHORIZATION) {
            Some(value) if value == format!("Bearer {MEMBER_KEY}").as_str() => {
                key(MEMBER, &MEMBER_SCOPES)
            }
            Some(value) if value == format!("Bearer {ADMIN_KEY}").as_str() => {
                key(ADMIN, &ADMIN_SCOPES)
            }
            Some(_) => Err(Error::Unauthorized),
            None => Ok(match person(headers) {
                Some(Seat::Member) => Actor::User {
                    id: MEMBER,
                    email: "sam@example.com".to_owned(),
                    roles: MEMBER_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                },
                Some(Seat::Admin) => Actor::User {
                    id: ADMIN,
                    email: "ada@example.com".to_owned(),
                    roles: vec!["admin".to_owned()],
                },
                None => Actor::Anonymous,
            }),
        };
        Box::pin(ready(actor))
    }

    struct Live {
        url: String,
        pool: PgPool,
        home: tempfile::TempDir,
    }

    fn command(live: &Live, key: &str, args: &[&str]) -> Command {
        let home = live.home.path();
        let mut command = Command::new(env!("CARGO_BIN_EXE_omzero"));
        command
            .args(args)
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("OMZ_URL", &live.url)
            .env("OMZ_API_KEY", key)
            .env_remove("OMZ_PROFILE")
            .env_remove("OMZ_FINGERPRINT")
            .env_remove("OMZ_CONFIG");
        command
    }

    async fn run(mut command: Command) -> Output {
        spawn_blocking(move || command.output().unwrap())
            .await
            .unwrap()
    }

    /// `omzero --json <args>` as the person with `key`; its JSON, or its stderr when it failed.
    async fn cli(live: &Live, key: &str, args: &[&str]) -> Result<Value, String> {
        let mut full = vec!["--json"];
        full.extend_from_slice(args);
        let output = run(command(live, key, &full)).await;
        if output.status.success() {
            Ok(serde_json::from_slice(&output.stdout).unwrap())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).into_owned())
        }
    }

    /// One `omzero mcp` session as the person with `key`: initialize, then each tool call in turn.
    /// Returns each call's result.
    async fn mcp(live: &Live, key: &str, calls: &[(&str, Value)]) -> Vec<Value> {
        let mut lines = vec![
            json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": {"name": "tasks-live", "version": "1"}
            }}),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        ];
        for (id, (name, arguments)) in (1_u32..).zip(calls) {
            lines.push(json!({"jsonrpc": "2.0", "id": id, "method": "tools/call",
                "params": {"name": name, "arguments": arguments}}));
        }
        let mut input = lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        input.push('\n');
        let mut command = command(live, key, &["mcp"]);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = spawn_blocking(move || {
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
        .unwrap();
        let replies: Vec<Value> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        (1_u64..=u64::try_from(calls.len()).unwrap())
            .map(|id| {
                let reply = replies.iter().find(|reply| reply["id"] == json!(id));
                let Some(reply) = reply else {
                    panic!(
                        "no reply {id}: {replies:?} {}",
                        String::from_utf8_lossy(&output.stderr)
                    )
                };
                reply["result"].clone()
            })
            .collect()
    }

    fn structured(result: &Value) -> &Value {
        assert_eq!(result["isError"], json!(false), "{result}");
        &result["structuredContent"]
    }

    fn database_url(base: &str, name: &str) -> String {
        let mut url = PgConnectOptions::from_str(base).unwrap().to_url_lossy();
        url.set_path(name);
        url.to_string()
    }

    /// Whether the server's own connection uses TLS.
    async fn wire(pool: &PgPool) -> Wire {
        let tls: bool = sqlx::query_scalar(
            "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if tls { Wire::Tls } else { Wire::Plain }
    }

    /// The engine's connection string with the TLS the server gives its node-postgres engine. The driver reads
    /// `sslmode=prefer` as `verify-full`, which a self-signed certificate on the native PostgreSQL fails.
    fn engine_database_url(base: &str, name: &str, wire: Wire) -> (String, EngineTls) {
        let options = PgConnectOptions::from_str(base).unwrap();
        let tls = EngineTls::of(options.get_ssl_mode(), wire, None);
        let mut url = options.to_url_lossy();
        url.set_path(name);
        url.set_query(None);
        url.query_pairs_mut()
            .extend_pairs(tls.node_postgres("/tmp/omz-database-ca.pem"));
        (url.to_string(), tls)
    }

    /// How many of the engine's connections to `db` use TLS, and how many do not.
    async fn engine_connections(pool: &PgPool, db: &str) -> (i64, i64) {
        sqlx::query_as(
            "SELECT count(*) FILTER (WHERE s.ssl), count(*) FILTER (WHERE NOT s.ssl) \
             FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid) WHERE a.datname = $1",
        )
        .bind(db)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn wait_healthy(url: &str) {
        let http = reqwest::Client::new();
        for _ in 0..180 {
            if let Ok(answer) = http.get(format!("{url}/api/health")).send().await
                && answer.status().is_success()
            {
                return;
            }
            sleep(Duration::from_secs(2)).await;
        }
        panic!("the task engine at {url} never answered /api/health");
    }

    #[tokio::test]
    async fn two_people_work_over_the_cli_and_mcp_against_a_real_engine() {
        with_engine(0, story).await;
    }

    /// Holds the web app up for a browser run; it checks nothing.
    /// With `OMZ_TEST_TASKS_UI_PORT` set, it serves `app/dist` on that port beside a second engine, as docs/modules/tasks.md describes.
    /// The cookie `omz_session=member` signs in the member, and `omz_session=admin` the admin.
    /// It stops when the file `OMZ_TEST_TASKS_UI_STOP` appears, or after an hour.
    /// Otherwise it skips.
    #[tokio::test]
    async fn hold_the_web_app_for_a_browser_run() {
        if env::var("OMZ_TEST_TASKS_UI_PORT").is_err() {
            eprintln!("skipped: OMZ_TEST_TASKS_UI_PORT is not set");
            return;
        }
        with_engine(1, hold).await;
    }

    /// Makes two databases and starts the engine on `OMZ_TEST_TASKS_PORT + offset`, runs `body`,
    /// then removes both; skips without `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS`.
    async fn with_engine<F, Fut>(offset: u16, body: F)
    where
        F: FnOnce(Story) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        install_crypto_provider();
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return;
        };
        let Ok(daemon) = env::var("OMZ_TEST_TASKS_DAEMON_ADDRESS") else {
            eprintln!("skipped: OMZ_TEST_TASKS_DAEMON_ADDRESS is not set");
            return;
        };
        let name = env::var("OMZ_TEST_TASKS_NAME").unwrap_or_else(|_| "omz-test-tasks".to_owned());
        let name = format!("{name}{}", if offset == 0 { "" } else { "-ui" });
        let port: u16 =
            env::var("OMZ_TEST_TASKS_PORT").map_or(17645, |port| port.parse().unwrap()) + offset;
        let prefix = env::var("OMZ_TEST_TASKS_DB").unwrap_or_else(|_| "omz_t_tasks".to_owned());
        let run_id = Uuid::now_v7().simple().to_string();
        let server_db = format!("{prefix}_{}", run_id.chars().skip(20).collect::<String>());
        let engine_db = format!("{server_db}_kaneo");
        let admin_pool = PgPool::connect(&base).await.unwrap();
        for db in [&server_db, &engine_db] {
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {db}")))
                .execute(&admin_pool)
                .await
                .unwrap();
        }

        // The engine, through the same runtime and service shape the server uses.
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::from_config(&Config::default());
        let wire = wire(&admin_pool).await;
        let (engine_url, tls) = engine_database_url(&base, &engine_db, wire);
        eprintln!("database {wire:?}; the engine connects with {tls:?}");
        let spec =
            omz_tasks::side_engine(&name, port, &Secret::new(engine_url), &Secret::new(&run_id));
        runtime.ensure(&spec, Policy::IfChanged).await.unwrap();
        let engine_addr = engines::address(&runtime, &spec).await.unwrap();
        mentions::register(&omz_tasks::MENTIONS);
        let told = tokio::spawn(body(Story {
            engine_url: format!("http://{engine_addr}"),
            daemon,
            engine_db: database_url(&base, &engine_db),
            server_db: database_url(&base, &server_db),
            secret: run_id,
            data_dir: dir.path().to_owned(),
        }))
        .await;
        let (secure, plain) = engine_connections(&admin_pool, &engine_db).await;
        eprintln!("engine connections over TLS: {secure}, without: {plain}");
        runtime.remove(&spec).await.unwrap();
        for db in [&server_db, &engine_db] {
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS {db} WITH (FORCE)"
            )))
            .execute(&admin_pool)
            .await
            .unwrap();
        }
        if let Err(failed) = told {
            resume_unwind(failed.into_panic());
        }
        if wire == Wire::Tls {
            assert!(secure > 0 && plain == 0, "TLS: {secure}, plain: {plain}");
        }
    }

    /// The server on `listener`, with Tasks, People, Notify, Mentions and MCP on a new database.
    /// It adopts the engine and puts the two people in the directory.
    /// It serves the web app from `web_dir` when there is one.
    async fn serve(
        story: Story,
        listener: TcpListener,
        web_dir: Option<PathBuf>,
    ) -> (AppState, Live) {
        let Story {
            engine_url,
            daemon,
            engine_db,
            server_db,
            secret,
            data_dir,
        } = story;
        wait_healthy(&engine_url).await;

        // The server: Tasks, People, Notify and MCP on a new database, the engine adopted.
        let config = Config {
            data_dir,
            web_dir,
            ..Config::default()
        };
        let state = AppState::new(
            config,
            vec![
                omz_people::spec(),
                omz_notify::spec(),
                omz_tasks::spec(),
                omz_mcp::spec(),
                omz_services::spec(),
                omz_mentions::spec(),
            ],
            authenticate,
        )
        .unwrap();
        state
            .attach_db(Db::connect(&server_db).await.unwrap())
            .await
            .unwrap();
        let pool = state.db().unwrap().pool().clone();
        for (id, email, person) in [
            (MEMBER, "sam@example.com", "Sam Member"),
            (ADMIN, "ada@example.com", "Ada Admin"),
        ] {
            sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(email)
                .bind(person)
                .execute(&pool)
                .await
                .unwrap();
        }
        for id in ["people", "notify", "tasks", "mcp", "mentions"] {
            module::set_state(&state, id, ModuleState::Enabled)
                .await
                .unwrap();
        }
        let port = listener.local_addr().unwrap().port();
        let hook = format!("http://{daemon}:{port}/api/v1/tasks/hooks/kaneo");
        settings::set(&pool, "tasks.hook_url", &hook).await.unwrap();
        omz_tasks::adopt(
            &state,
            omz_tasks::Adopted {
                url: engine_url.clone(),
                origin: "https://tasks.omz.invalid".to_owned(),
                system_password: Secret::new(&secret),
                database_url: Some(Secret::new(engine_db)),
            },
        )
        .await
        .unwrap();
        state.set_mode(Mode::Ready);
        let app = omz_server::router(state.clone()).route("/api/me", get(me));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let live = Live {
            url: format!("http://127.0.0.1:{port}"),
            pool,
            home: tempfile::tempdir().unwrap(),
        };
        (state, live)
    }

    /// Holds the web app up, as `hold_the_web_app_for_a_browser_run` says.
    async fn hold(story: Story) {
        let port = env::var("OMZ_TEST_TASKS_UI_PORT").unwrap_or_default();
        let listener = TcpListener::bind(format!("0.0.0.0:{port}")).await.unwrap();
        let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/dist");
        let (_state, live) = serve(story, listener, Some(web)).await;
        let stop = PathBuf::from(
            env::var("OMZ_TEST_TASKS_UI_STOP").unwrap_or_else(|_| "/nonexistent".to_owned()),
        );
        eprintln!("the web app is up at {}", live.url);
        for _ in 0..3600 {
            if stop.exists() {
                break;
            }
            sleep(Duration::from_secs(1)).await;
        }
        live.pool.close().await;
    }

    /// `/api/me` for the two people, which the identity module answers on a real server.
    async fn me(headers: HeaderMap) -> Response {
        let all: Vec<String> = ["people", "notify", "tasks", "mcp", "services"]
            .iter()
            .flat_map(|id| ["read", "write", "admin"].map(|level| format!("{id}:{level}")))
            .collect();
        let member: Vec<String> = MEMBER_SCOPES.iter().map(|s| (*s).to_owned()).collect();
        match person(&headers) {
            Some(Seat::Member) => Json(json!({"id": MEMBER, "email": "sam@example.com",
                "name": "Sam Member", "roles": member, "permissions": member, "photo_url": null}))
            .into_response(),
            Some(Seat::Admin) => Json(json!({"id": ADMIN, "email": "ada@example.com",
                "name": "Ada Admin", "roles": ["admin"], "permissions": all, "photo_url": null}))
            .into_response(),
            None => Error::Unauthorized.into_response(),
        }
    }

    enum Seat {
        Member,
        Admin,
    }

    /// Who the browser's session cookie says is signed in.
    fn person(headers: &HeaderMap) -> Option<Seat> {
        let cookies = headers.get(header::COOKIE)?.to_str().ok()?;
        cookies.split(';').find_map(|cookie| match cookie.trim() {
            "omz_session=member" => Some(Seat::Member),
            "omz_session=admin" => Some(Seat::Admin),
            _ => None,
        })
    }

    struct Story {
        engine_url: String,
        /// This machine's address as the engine's pod reaches it.
        daemon: String,
        engine_db: String,
        server_db: String,
        secret: String,
        data_dir: PathBuf,
    }

    /// Workspace labels are renamed, recoloured and deleted, and a link comes off a task, over the CLI and MCP.
    /// The task that carries the label changes with it, and deleting the label takes it off the task.
    async fn labels_and_links(live: &Live, workspace: &str, reference: &str) {
        let made = mcp(
            live,
            MEMBER_KEY,
            &[
                (
                    "tasks_label_create",
                    json!({"workspace": workspace, "body": {"name": "bug", "color": "#b83a32"}}),
                ),
                (
                    "tasks_label_create",
                    json!({"workspace": workspace, "body": {"name": "ui", "color": "#2f807d"}}),
                ),
                (
                    "tasks_link_add",
                    json!({"task": reference, "body": {"url": "https://example.org/pour", "title": "Pour plan"}}),
                ),
            ],
        )
        .await;
        let bug = structured(&made[0])["id"].as_str().unwrap().to_owned();
        let link = structured(&made[2])["id"].as_str().unwrap().to_owned();
        cli(
            live,
            MEMBER_KEY,
            &["tasks", "label-attach", reference, &bug],
        )
        .await
        .unwrap();
        let labels = cli(live, MEMBER_KEY, &["tasks", "labels", workspace])
            .await
            .unwrap();
        let counts: Vec<(&Value, &Value)> = labels["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|label| (&label["name"], &label["task_count"]))
            .collect();
        assert_eq!(
            counts,
            [(&json!("bug"), &json!(1)), (&json!("ui"), &json!(0))],
            "{labels}"
        );
        let update = |data: Value| {
            let bug = bug.clone();
            async move {
                cli(
                    live,
                    MEMBER_KEY,
                    &[
                        "tasks",
                        "label-update",
                        workspace,
                        &bug,
                        "--data",
                        &data.to_string(),
                    ],
                )
                .await
            }
        };
        let taken = update(json!({"name": "ui"})).await.unwrap_err();
        assert!(taken.contains("label_exists"), "{taken}");
        let renamed = update(json!({"name": "defect", "color": "#3f6fb5"}))
            .await
            .unwrap();
        assert_eq!(
            (&renamed["id"], &renamed["name"], &renamed["color"]),
            (&json!(bug), &json!("defect"), &json!("#3f6fb5")),
            "{renamed}"
        );
        removals(live, workspace, reference, &bug, &link).await;
    }

    /// The renamed label and the link are on the task.
    /// Then the link comes off over the CLI, and the label is deleted over MCP, which takes it off the task too.
    async fn removals(live: &Live, workspace: &str, reference: &str, bug: &str, link: &str) {
        let carried = cli(live, MEMBER_KEY, &["tasks", "get", reference])
            .await
            .unwrap();
        assert_eq!(
            carried["labels"],
            json!([{"id": bug, "name": "defect", "color": "#3f6fb5"}]),
            "{carried}"
        );
        assert_eq!(carried["links"][0]["id"], json!(link), "{carried}");
        cli(live, MEMBER_KEY, &["tasks", "link-remove", reference, link])
            .await
            .unwrap();
        let gone = mcp(
            live,
            MEMBER_KEY,
            &[
                (
                    "tasks_label_delete",
                    json!({"workspace": workspace, "label": bug}),
                ),
                ("tasks_get", json!({"task": reference})),
                ("tasks_labels", json!({"workspace": workspace})),
            ],
        )
        .await;
        assert_eq!(gone[0]["isError"], json!(false), "{gone:?}");
        let task = structured(&gone[1]);
        assert_eq!(
            (&task["labels"], &task["links"]),
            (&json!([]), &json!([])),
            "{task}"
        );
        let left: Vec<&Value> = structured(&gone[2])["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|label| &label["name"])
            .collect();
        assert_eq!(left, [&json!("ui")]);
        let actions: Vec<String> = sqlx::query_scalar(
            "SELECT action FROM omz.audit_log WHERE action LIKE 'tasks.l%' ORDER BY id",
        )
        .fetch_all(&live.pool)
        .await
        .unwrap();
        assert_eq!(
            actions,
            [
                "tasks.label.update",
                "tasks.link.remove",
                "tasks.label.delete"
            ]
        );
    }

    /// Everything between starting the engine and removing it.
    #[expect(
        clippy::too_many_lines,
        clippy::cognitive_complexity,
        reason = "one story, start to end"
    )]
    async fn story(story: Story) {
        let listener = TcpListener::bind("0.0.0.0:0").await.unwrap();
        let (_state, live) = serve(story, listener, None).await;
        let pool = live.pool.clone();

        // The member makes a project and a task over the CLI.
        let workspaces = cli(&live, MEMBER_KEY, &["tasks", "workspaces"])
            .await
            .unwrap();
        let workspace = workspaces["items"][0]["id"].as_str().unwrap().to_owned();
        let project = cli(
            &live,
            MEMBER_KEY,
            &[
                "tasks",
                "project-create",
                "--data",
                &json!({"workspace_id": workspace, "name": "Site rollout", "key": "OPS"})
                    .to_string(),
            ],
        )
        .await
        .unwrap();
        let project_id = project["id"].as_str().unwrap().to_owned();
        let task = cli(
            &live,
            MEMBER_KEY,
            &[
                "tasks",
                "create",
                &project_id,
                "--data",
                &json!({"title": "Pour the slab", "priority": "high"}).to_string(),
            ],
        )
        .await
        .unwrap();
        let reference = task["ref"].as_str().unwrap().to_owned();
        assert_eq!(reference, "OPS-1", "{task}");
        assert_eq!(task["creator_id"], json!(MEMBER), "{task}");
        assert_eq!(task["priority"], json!("high"), "{task}");
        let again = cli(&live, MEMBER_KEY, &["tasks", "get", &reference])
            .await
            .unwrap();
        assert_eq!(again["title"], json!("Pour the slab"));
        let moved = cli(
            &live,
            MEMBER_KEY,
            &[
                "tasks",
                "update",
                &reference,
                "--data",
                &json!({"status": "in-progress", "start_date": "2026-12-20"}).to_string(),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            (&moved["status"], &moved["start_date"]),
            (&json!("in-progress"), &json!("2026-12-20")),
            "{moved}"
        );

        // The admin reads and updates it over MCP: assigns it to the member and mentions them twice.
        let mention = format!("@[Sam Member](person:{MEMBER}) can you take this?");
        let described = format!("Check the forms with @[Sam Member](person:{MEMBER}) first.");
        let results = mcp(
            &live,
            ADMIN_KEY,
            &[
                ("tasks_get", json!({"task": reference})),
                (
                    "tasks_update",
                    json!({"task": reference, "body": {
                        "assignee_id": MEMBER, "title": "Pour the east slab", "description": described,
                    }}),
                ),
                (
                    "tasks_comment",
                    json!({"task": reference, "body": {"body": mention}}),
                ),
                ("tasks_admin_status", json!({})),
            ],
        )
        .await;
        assert_eq!(structured(&results[0])["ref"], json!(reference));
        let updated = structured(&results[1]);
        assert_eq!(updated["assignee_id"], json!(MEMBER), "{updated}");
        assert_eq!(updated["title"], json!("Pour the east slab"));
        assert_eq!(updated["description"], json!(described), "{updated}");

        // The member finds the task to mention through mentions.search, which asks the engine as them.
        let task_id = task["id"].as_str().unwrap();
        let mentionable = json!([{"kind": "task", "id": task_id, "label": "Pour the east slab",
            "detail": reference, "url": format!("/tasks/{task_id}"),
            "markup": format!("@[Pour the east slab](task:{task_id})")}]);
        let found = mcp(
            &live,
            MEMBER_KEY,
            &[(
                "mentions_search",
                json!({"q": "east slab", "kinds": "task"}),
            )],
        )
        .await;
        assert_eq!(structured(&found[0])["items"], mentionable, "{found:?}");
        let found = cli(
            &live,
            MEMBER_KEY,
            &[
                "mentions",
                "search",
                "--q",
                "east",
                "--kinds",
                "task,person",
            ],
        )
        .await
        .unwrap();
        assert_eq!(found["items"], mentionable, "{found}");
        let comment = structured(&results[2]);
        assert_eq!(comment["author_id"], json!(ADMIN), "{comment}");
        assert_eq!(comment["body"], json!(mention), "{comment}");
        assert!(structured(&results[3]).is_object());

        // Each change is the person who made it, in the engine's own history too.
        let activity = cli(&live, MEMBER_KEY, &["tasks", "activity", &reference])
            .await
            .unwrap();
        let actors: Vec<&Value> = activity["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| &entry["actor_id"])
            .collect();
        assert!(actors.contains(&&json!(MEMBER)), "{activity}");
        assert!(actors.contains(&&json!(ADMIN)), "{activity}");
        let mine = cli(&live, MEMBER_KEY, &["tasks", "mine"]).await.unwrap();
        assert_eq!(mine["items"][0]["ref"], json!(reference), "{mine}");
        labels_and_links(&live, &workspace, &reference).await;

        // A member may not run the admin operations, over either path; the admin may.
        let refused = cli(&live, MEMBER_KEY, &["tasks", "admin-status"])
            .await
            .unwrap_err();
        assert!(refused.contains("tasks:admin"), "{refused}");
        let refused = cli(&live, MEMBER_KEY, &["tasks", "project-delete", &project_id])
            .await
            .unwrap_err();
        assert!(refused.contains("tasks:admin"), "{refused}");
        let refused = mcp(&live, MEMBER_KEY, &[("tasks_admin_sync", json!({}))]).await;
        assert_eq!(refused[0]["isError"], json!(true), "{refused:?}");
        let status = cli(&live, ADMIN_KEY, &["tasks", "admin-status"])
            .await
            .unwrap();
        assert_eq!(status["healthy"], json!(true), "{status}");

        // The member heard about both mentions and, through the engine's webhook, the assignment.
        let mention = format!("Ada Admin mentioned you on {reference}");
        let assigned = format!("Ada Admin assigned you {reference}");
        let in_description = format!("Ada Admin mentioned you in {reference}");
        let expected = [&mention, &assigned, &in_description];
        let mut titles: Vec<String> = Vec::new();
        for _ in 0..60 {
            titles = sqlx::query_scalar(
                "SELECT title FROM omz.notify_inbox WHERE person_id = $1 ORDER BY id",
            )
            .bind(MEMBER)
            .fetch_all(&live.pool)
            .await
            .unwrap();
            if expected.iter().all(|title| titles.contains(title)) {
                break;
            }
            sleep(Duration::from_secs(1)).await;
        }
        for title in expected {
            assert!(titles.contains(title), "{title}: {titles:?}");
        }
        let admin_told: i64 =
            sqlx::query_scalar("SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1")
                .bind(ADMIN)
                .fetch_one(&live.pool)
                .await
                .unwrap();
        assert_eq!(admin_told, 0, "nobody hears about their own change");
        pool.close().await;
    }
}
