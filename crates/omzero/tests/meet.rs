//! Meetings through the generated `omzero meet` commands and the MCP tools, on the real module.
//! Skips when `OMZ_TEST_DATABASE_URL` is unset.

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::future::ready;
    use std::path::Path;
    use std::process::{Command, Output};
    use std::str::FromStr;
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::http::{HeaderMap, header};
    use omz_core::auth::AuthFuture;
    use omz_core::module::{self, ModuleState};
    use omz_core::{Actor, AppState, Config, Db, Error, settings};
    use omz_meet::token::{Claims, verify};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tempfile::TempDir;
    use tokio::net::TcpListener;
    use tokio::task::spawn_blocking;
    use uuid::Uuid;

    const ADA: Uuid = Uuid::from_u128(0xada);
    const BOB: Uuid = Uuid::from_u128(0xb0b);

    /// `omz_k_ada` and `omz_k_bob` are two people's keys that may read and make meetings.
    fn authenticate<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        let owner = match headers.get(header::AUTHORIZATION) {
            Some(value) if value == "Bearer omz_k_ada" => Some(ADA),
            Some(value) if value == "Bearer omz_k_bob" => Some(BOB),
            Some(_) => {
                return Box::pin(ready(Err(Error::Unauthorized)));
            }
            None => None,
        };
        let actor = owner.map_or(Actor::Anonymous, |owner| Actor::ApiKey {
            key_id: Uuid::now_v7(),
            owner,
            scopes: vec!["meet:read".into(), "meet:write".into()],
        });
        Box::pin(ready(Ok(actor)))
    }

    struct Server {
        url: String,
        data: TempDir,
        admin: PgPool,
        name: String,
    }

    impl Server {
        /// Meetings and MCP on a new database, with meetings on under `work.example.com`.
        async fn start() -> Option<Self> {
            let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
                eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
                return None;
            };
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_t_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let mut db_url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
            db_url.set_path(&name);
            let data = tempfile::tempdir().unwrap();
            let config = Config {
                data_dir: data.path().to_owned(),
                ..Config::default()
            };
            let state = AppState::new(
                config,
                vec![omz_meet::spec(), omz_mcp::spec()],
                authenticate,
            )
            .unwrap();
            state
                .attach_db(Db::connect(db_url.as_str()).await.unwrap())
                .await
                .unwrap();
            module::set_state(&state, "meet", ModuleState::Enabled)
                .await
                .unwrap();
            let pool = state.db().unwrap().pool().clone();
            settings::set(&pool, "meet.state", &json!({"domain": "work.example.com"}))
                .await
                .unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move {
                axum::serve(listener, omz_server::router(state))
                    .await
                    .unwrap();
            });
            Some(Self {
                url,
                data,
                admin,
                name,
            })
        }

        async fn stop(self) {
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }

        /// `omzero --json <args>` with `key`; its parsed output, or null when it printed nothing.
        async fn omzero(&self, home: &Path, key: &str, args: &[&str]) -> Value {
            let mut command = Command::new(env!("CARGO_BIN_EXE_omzero"));
            command
                .arg("--json")
                .args(args)
                .env("HOME", home)
                .env("XDG_CONFIG_HOME", home.join("config"))
                .env("XDG_CACHE_HOME", home.join("cache"))
                .env("OMZ_URL", &self.url)
                .env("OMZ_API_KEY", key)
                .env_remove("OMZ_PROFILE")
                .env_remove("OMZ_FINGERPRINT");
            let output: Output = spawn_blocking(move || command.output().unwrap())
                .await
                .unwrap();
            assert!(
                output.status.success(),
                "{args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let stdout = String::from_utf8_lossy(&output.stdout);
            if stdout.trim().is_empty() {
                Value::Null
            } else {
                serde_json::from_str(&stdout).unwrap()
            }
        }

        /// One MCP request with `key`; the JSON-RPC reply.
        async fn mcp(&self, key: &str, method: &str, params: Value) -> Value {
            let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            let text = reqwest::Client::new()
                .post(format!("{}/mcp", self.url))
                .header("authorization", format!("Bearer {key}"))
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", "2025-06-18")
                .body(body.to_string())
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            text.lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .chain([text.as_str()])
                .find_map(|message| serde_json::from_str::<Value>(message.trim()).ok())
                .unwrap_or(Value::Null)
        }

        /// What an MCP tool answered.
        async fn tool(&self, key: &str, name: &str, arguments: Value) -> Value {
            let reply = self
                .mcp(
                    key,
                    "tools/call",
                    json!({"name": name, "arguments": arguments}),
                )
                .await;
            assert_eq!(reply["result"]["isError"], json!(false), "{reply}");
            reply["result"]["structuredContent"].clone()
        }

        /// The claims of the token in a join link, checked against the server's own secret.
        fn claims(&self, link: &Value) -> Claims {
            let url = link["url"].as_str().unwrap();
            let (room, token) = url.split_once("?jwt=").unwrap();
            assert!(room.starts_with("https://meet.work.example.com/"), "{url}");
            let secrets: Value = serde_json::from_slice(
                &fs::read(self.data.path().join("meet/secrets.json")).unwrap(),
            )
            .unwrap();
            let secret = secrets["jwt"].as_str().unwrap();
            let now = i64::try_from(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_secs(),
            )
            .unwrap();
            verify(token, secret.as_bytes(), now).unwrap()
        }
    }

    #[tokio::test]
    async fn the_command_makes_reads_changes_and_joins_a_room_as_its_caller() {
        let Some(server) = Server::start().await else {
            return;
        };
        let home = tempfile::tempdir().unwrap();
        let made = server
            .omzero(
                home.path(),
                "omz_k_ada",
                &[
                    "meet",
                    "rooms-create",
                    "--data",
                    r#"{"title":"Weekly ops","slug":"weekly-ops"}"#,
                ],
            )
            .await;
        assert_eq!(made["slug"], "weekly-ops");
        assert_eq!(made["created_by"], json!(ADA));
        assert_eq!(made["link"], "https://work.example.com/meet/weekly-ops");
        let id = made["id"].as_str().unwrap().to_owned();

        let read = server
            .omzero(home.path(), "omz_k_bob", &["meet", "rooms-get", &id])
            .await;
        assert_eq!(read["title"], "Weekly ops");
        assert_eq!(read["status"], "open");

        let changed = server
            .omzero(
                home.path(),
                "omz_k_ada",
                &[
                    "meet",
                    "rooms-update",
                    &id,
                    "--data",
                    r#"{"title":"Weekly ops (Tue)","guests_allowed":false}"#,
                ],
            )
            .await;
        assert_eq!(changed["title"], "Weekly ops (Tue)");
        assert_eq!(changed["guests_allowed"], false);
        let listed = server
            .omzero(home.path(), "omz_k_bob", &["meet", "rooms-list"])
            .await;
        assert_eq!(listed["items"][0]["title"], "Weekly ops (Tue)");

        let bob = server
            .omzero(home.path(), "omz_k_bob", &["meet", "join", &id])
            .await;
        let claims = server.claims(&bob);
        assert_eq!(claims.room, "weekly-ops");
        assert_eq!(claims.context.user.id, BOB.to_string());
        assert!(!claims.context.user.moderator);
        let ada = server
            .omzero(home.path(), "omz_k_ada", &["meet", "join", &id])
            .await;
        let claims = server.claims(&ada);
        assert_eq!(claims.context.user.id, ADA.to_string());
        assert!(claims.context.user.moderator);

        let status = server
            .omzero(home.path(), "omz_k_bob", &["meet", "status"])
            .await;
        assert_eq!(status["enabled"], true);
        assert_eq!(status["url"], "https://meet.work.example.com");
        server
            .omzero(home.path(), "omz_k_ada", &["meet", "rooms-delete", &id])
            .await;
        let listed = server
            .omzero(home.path(), "omz_k_bob", &["meet", "rooms-list"])
            .await;
        assert_eq!(listed["items"], json!([]));
        server.stop().await;
    }

    #[tokio::test]
    async fn mcp_tools_make_read_change_and_join_a_room_as_their_caller() {
        let Some(server) = Server::start().await else {
            return;
        };
        let tools = server.mcp("omz_k_ada", "tools/list", json!({})).await;
        let tools = tools["result"]["tools"].as_array().unwrap();
        let tool = |name: &str| {
            tools
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap_or_else(|| panic!("no tool {name}"))
                .clone()
        };
        for name in [
            "meet_rooms_list",
            "meet_rooms_get",
            "meet_rooms_create",
            "meet_rooms_update",
            "meet_join",
            "meet_invite",
            "meet_enable",
        ] {
            tool(name);
        }
        assert_eq!(
            tool("meet_rooms_delete")["annotations"]["destructiveHint"],
            true
        );
        assert_eq!(tool("meet_disable")["annotations"]["destructiveHint"], true);
        assert_eq!(tool("meet_status")["annotations"]["readOnlyHint"], true);
        assert_eq!(tool("meet_rooms_list")["annotations"]["readOnlyHint"], true);

        let made = server
            .tool(
                "omz_k_ada",
                "meet_rooms_create",
                json!({"body": {"title": "Design review"}}),
            )
            .await;
        let id = made["id"].as_str().unwrap().to_owned();
        let slug = made["slug"].as_str().unwrap().to_owned();
        assert!(slug.starts_with("design-review-"), "{slug}");
        let read = server
            .tool("omz_k_bob", "meet_rooms_get", json!({"id": id}))
            .await;
        assert_eq!(read["created_by"], json!(ADA));
        let changed = server
            .tool(
                "omz_k_ada",
                "meet_rooms_update",
                json!({"id": id, "body": {"starts_at": "2030-01-01T09:00:00Z"}}),
            )
            .await;
        assert_eq!(changed["status"], "scheduled");
        let refused = server
            .mcp(
                "omz_k_bob",
                "tools/call",
                json!({"name": "meet_rooms_update", "arguments": {"id": id, "body": {"title": "Mine"}}}),
            )
            .await;
        assert_eq!(refused["result"]["isError"], true, "{refused}");

        let link = server
            .tool("omz_k_bob", "meet_join", json!({"id": id}))
            .await;
        let claims = server.claims(&link);
        assert_eq!(claims.room, slug);
        assert_eq!(claims.context.user.id, BOB.to_string());
        assert!(!claims.context.user.moderator);
        server.stop().await;
    }
}
