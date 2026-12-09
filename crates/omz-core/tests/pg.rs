#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::str::FromStr;
    use utoipa::openapi::OpenApi;

    use axum::Router;
    use axum::http::StatusCode;
    use omz_core::auth::setup_authenticator;
    use omz_core::module::{self, ModuleSpec, ModuleState};
    use omz_core::{
        Actor, AppState, Config, Db, Error, MIGRATOR, Mode, audit, run_migrations, settings,
    };
    use serde_json::{Value, json};
    use sqlx::migrate::Migrator;
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use uuid::Uuid;

    /// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL`.
    struct TempDb {
        admin: PgPool,
        name: String,
        url: String,
    }

    impl TempDb {
        async fn create() -> Option<Self> {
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
            let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
            url.set_path(&name);
            Some(Self {
                admin,
                name,
                url: url.to_string(),
            })
        }

        async fn drop(self) {
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    fn spec(id: &'static str, default: ModuleState) -> ModuleSpec {
        ModuleSpec {
            id,
            name: id,
            default_enabled: default.is_enabled(),
            migrator: None,
            routes: |_| Router::new(),
            openapi: OpenApi::default,
        }
    }

    async fn attached(url: &str) -> AppState {
        let specs = vec![
            spec("people", ModuleState::Enabled),
            spec("docs", ModuleState::Disabled),
        ];
        let state = AppState::new(Config::default(), specs, setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(url).await.unwrap())
            .await
            .unwrap();
        state
    }

    async fn versions(db: &Db) -> Vec<i64> {
        sqlx::query_scalar("SELECT version FROM omz._sqlx_migrations ORDER BY version")
            .fetch_all(db.pool())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn attach_migrates_and_enters_ready_mode_only_after_setup() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let state = attached(&temp.url).await;
        let db = state.db().unwrap();
        assert_eq!(versions(db).await, [1000]);
        assert_eq!(state.mode(), Mode::Setup);
        let again = state.attach_db(Db::connect(&temp.url).await.unwrap()).await;
        assert!(matches!(
            again,
            Err(Error::Conflict {
                code: "database_already_set",
                ..
            })
        ));

        settings::set(db.pool(), settings::SETUP_COMPLETE, &true)
            .await
            .unwrap();
        assert_eq!(attached(&temp.url).await.mode(), Mode::Ready);
        temp.drop().await;
    }

    #[tokio::test]
    async fn migrations_no_module_knows_any_more_are_left_alone() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let db = Db::connect(&temp.url).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("99000_extra.sql"),
            "CREATE TABLE omz.extra (id int)",
        )
        .unwrap();
        let extra = Migrator::new(dir.path()).await.unwrap();
        run_migrations(&db, &[&MIGRATOR, &extra]).await.unwrap();
        assert_eq!(versions(&db).await, [1000, 99000]);
        run_migrations(&db, &[&MIGRATOR]).await.unwrap();
        let search_path: String = sqlx::query_scalar("SHOW search_path")
            .fetch_one(db.pool())
            .await
            .unwrap();
        assert_eq!(search_path, "omz");
        sqlx::query("INSERT INTO extra VALUES (1)")
            .execute(db.pool())
            .await
            .unwrap();
        temp.drop().await;
    }

    #[tokio::test]
    async fn settings_round_trip_and_overwrite() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let state = attached(&temp.url).await;
        let pool = state.db().unwrap().pool();
        assert_eq!(settings::get::<Value>(pool, "theme").await.unwrap(), None);
        settings::set(pool, "theme", &json!({"mode": "dark"}))
            .await
            .unwrap();
        settings::set(pool, "theme", &json!({"mode": "light"}))
            .await
            .unwrap();
        assert_eq!(
            settings::get::<Value>(pool, "theme").await.unwrap(),
            Some(json!({"mode": "light"}))
        );
        temp.drop().await;
    }

    #[tokio::test]
    async fn audit_records_who_did_what_to_what() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let state = attached(&temp.url).await;
        let pool = state.db().unwrap().pool();
        let owner = Uuid::now_v7();
        let actor = Actor::ApiKey {
            key_id: Uuid::now_v7(),
            owner,
            scopes: vec![],
        };
        let id = audit::record(pool, &actor, "people.update", "person:42", &json!({"a": 1}))
            .await
            .unwrap();
        let row: (String, Option<Uuid>, String, String, Value) = sqlx::query_as(
            "SELECT actor_kind, actor_id, action, target, data FROM omz.audit_log WHERE id = $1",
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(
            row,
            (
                "api_key".to_owned(),
                Some(owner),
                "people.update".to_owned(),
                "person:42".to_owned(),
                json!({"a": 1})
            )
        );
        temp.drop().await;
    }

    #[tokio::test]
    async fn module_states_persist_across_restarts() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let state = attached(&temp.url).await;
        let stored: Vec<(String, bool)> =
            sqlx::query_as("SELECT id, enabled FROM omz.modules ORDER BY id")
                .fetch_all(state.db().unwrap().pool())
                .await
                .unwrap();
        assert_eq!(
            stored,
            [("docs".to_owned(), false), ("people".to_owned(), true)]
        );
        module::set_state(&state, "docs", ModuleState::Enabled)
            .await
            .unwrap();
        module::set_state(&state, "people", ModuleState::Disabled)
            .await
            .unwrap();
        assert_eq!(state.module("docs").unwrap().state(), ModuleState::Enabled);
        assert!(matches!(
            module::set_state(&state, "nope", ModuleState::Enabled).await,
            Err(Error::NotFound { what: "module" })
        ));

        let restarted = attached(&temp.url).await;
        assert_eq!(
            restarted.module("docs").unwrap().state(),
            ModuleState::Enabled
        );
        assert_eq!(
            restarted.module("people").unwrap().state(),
            ModuleState::Disabled
        );
        temp.drop().await;
    }

    #[tokio::test]
    async fn constraint_violations_answer_4xx() {
        let Some(temp) = TempDb::create().await else {
            return;
        };
        let state = attached(&temp.url).await;
        let pool = state.db().unwrap().pool();
        for sql in [
            "CREATE TABLE parent (id int PRIMARY KEY)",
            "CREATE TABLE child (parent int REFERENCES parent)",
            "INSERT INTO parent VALUES (1)",
        ] {
            sqlx::query(sql).execute(pool).await.unwrap();
        }
        let duplicate = sqlx::query("INSERT INTO parent VALUES (1)")
            .execute(pool)
            .await
            .unwrap_err();
        let error = Error::from(duplicate);
        assert_eq!(error.status(), StatusCode::CONFLICT);
        assert_eq!(error.body().error.code, "already_exists");
        let dangling = sqlx::query("INSERT INTO child VALUES (2)")
            .execute(pool)
            .await
            .unwrap_err();
        let error = Error::from(dangling);
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(error.body().error.code, "invalid_reference");
        temp.drop().await;
    }

    #[tokio::test]
    async fn connect_rejects_a_bad_url() {
        assert!(matches!(
            Db::connect("mysql://nope").await,
            Err(Error::Db(_))
        ));
    }
}
