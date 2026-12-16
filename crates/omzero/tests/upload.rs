//! `--file` uploads through the real Docs routes. Skips when `OMZ_TEST_DATABASE_URL` is unset.

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::future::ready;
    use std::path::Path;
    use std::process::{Command, Output};
    use std::str::FromStr;

    use axum::http::{HeaderMap, header};
    use omz_core::auth::AuthFuture;
    use omz_core::module::{self, ModuleState};
    use omz_core::{Actor, AppState, Config, Db, Error};
    use omz_server::modules;
    use serde_json::Value;
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use tokio::task::spawn_blocking;
    use uuid::Uuid;

    const OWNER: Uuid = Uuid::from_u128(0xada);

    fn authenticate<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
        let actor = match headers.get(header::AUTHORIZATION) {
            Some(value) if value == "Bearer omz_k_test" => Ok(Actor::User {
                id: OWNER,
                email: "ada@example.org".into(),
                roles: vec!["admin".into()],
            }),
            Some(_) => Err(Error::Unauthorized),
            None => Ok(Actor::Anonymous),
        };
        Box::pin(ready(actor))
    }

    async fn omzero(url: &str, home: &Path, args: &[&str]) -> Value {
        let mut command = Command::new(env!("CARGO_BIN_EXE_omzero"));
        command
            .args(["--json"])
            .args(args)
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("OMZ_URL", url)
            .env("OMZ_API_KEY", "omz_k_test")
            .env_remove("OMZ_PROFILE")
            .env_remove("OMZ_FINGERPRINT");
        let output: Output = spawn_blocking(move || command.output().unwrap())
            .await
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_str(&stdout).unwrap()
    }

    /// Serves Docs (enabled) and MCP on a new database; the base URL, the pool, the server pool and the name.
    async fn docs_server() -> Option<(String, PgPool, PgPool, String)> {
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
        let state = AppState::new(
            Config::default(),
            modules::all()
                .into_iter()
                .filter(|spec| ["access", "people", "docs", "mcp"].contains(&spec.id))
                .collect(),
            authenticate,
        )
        .unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        module::set_state(&state, "docs", ModuleState::Enabled)
            .await
            .unwrap();
        let pool = state.db().unwrap().pool().clone();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name, active) VALUES ($1, 'ada@example.org', 'Ada', true)",
        )
        .bind(OWNER)
        .execute(&pool)
        .await
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, omz_server::router(state))
                .await
                .unwrap();
        });
        Some((base_url, pool, server, name))
    }

    #[tokio::test]
    async fn file_flags_upload_a_docs_attachment() {
        let Some((base_url, pool, server, name)) = docs_server().await else {
            return;
        };
        let home = tempfile::tempdir().unwrap();
        let space = r#"{"key":"TEAM","name":"Team"}"#;
        omzero(
            &base_url,
            home.path(),
            &["docs", "space", "create", "--data", space],
        )
        .await;
        let page = r#"{"space_key":"TEAM","title":"Plan","format":"markdown","content":"hello"}"#;
        let page = omzero(
            &base_url,
            home.path(),
            &["docs", "page", "create", "--data", page],
        )
        .await;
        let page_id = page["id"].as_str().unwrap();
        let file = home.path().join("notes.txt");
        fs::write(&file, b"first notes").unwrap();
        let flag = format!("file=@{}", file.display());
        let uploaded = omzero(
            &base_url,
            home.path(),
            &["docs", "attachment", "upload", page_id, "--file", &flag],
        )
        .await;
        assert_eq!(
            (&uploaded["filename"], &uploaded["mime"], &uploaded["size"]),
            (
                &Value::from("notes.txt"),
                &Value::from("text/plain"),
                &Value::from(11)
            ),
            "{uploaded}"
        );
        let stored: Vec<u8> = sqlx::query_scalar(
            "SELECT b.bytes FROM omz.docs_page_attachments a \
             JOIN omz.docs_files f ON f.id = a.blob_id JOIN omz.docs_blobs b ON b.sha256 = f.sha256 \
             WHERE a.page_id = $1::uuid",
        )
        .bind(page_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, b"first notes");

        pool.close().await;
        sqlx::query(AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
            .execute(&server)
            .await
            .unwrap();
    }
}
