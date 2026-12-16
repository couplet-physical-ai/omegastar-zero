#[cfg(test)]
mod tests {
    use std::env;
    use std::fs as std_fs;
    use std::iter;
    use std::path::Path;
    use std::ptr;
    use std::slice;
    use std::str::FromStr;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::{Body, to_bytes};
    use axum::extract::State;
    use axum::http::{Request, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::actor::{Membership, MembershipFuture};
    use omz_core::auth::setup_authenticator;
    use omz_core::config::{Secret, Service};
    use omz_core::error::ErrorBody;
    use omz_core::{Actor, AppState, Config, Db, Error, ModuleSpec, run_migrations, settings};
    use omz_services::AgentCall;
    use serde_json::{Map, Value, json};
    use sqlx::migrate::Migrator;
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions, PgConnection};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tower::ServiceExt;
    use uuid::{Uuid, Variant};

    use crate::blobs::{self, BlobStore};
    use crate::caller::{Caller, Level, Origin, forget_principals};
    use crate::config::{self, BLOB_STORE, StoreKind};
    use crate::db::acl::{self, PageAccess, SpaceAccess};
    use crate::db::grants::{self, Grant};
    use crate::db::{self, Tx};
    use crate::error::{
        archived as archived_error, level_required, page_not_found, personal_private,
        principal_form, space_not_found, unknown_principals, verified_required,
    };
    use crate::principals::{self, Person, PrincipalQuery, UnitKind, person_key, unit_key};

    /// Engineering; a member of the Platform team and the On call group.
    const ADA: Uuid = Uuid::from_u128(0xa1);
    /// Engineering.
    const BOB: Uuid = Uuid::from_u128(0xb2);
    /// No department.
    const CAROL: Uuid = Uuid::from_u128(0xc3);
    const ROOT: Uuid = Uuid::from_u128(0xd4);
    /// Inactive.
    const GONE: Uuid = Uuid::from_u128(0xe5);
    /// Their group membership cannot be read.
    const LOST: Uuid = Uuid::from_u128(0xf6);
    const NOBODY: Uuid = Uuid::from_u128(0x999);
    const ENG: Uuid = Uuid::from_u128(0x100);
    /// A department with no one in it.
    const OPS: Uuid = Uuid::from_u128(0x101);
    const PLATFORM: Uuid = Uuid::from_u128(0x200);
    const ONCALL: Uuid = Uuid::from_u128(0x201);
    const RW: [&str; 2] = ["docs:read", "docs:write"];

    struct TestDb {
        admin: PgPool,
        name: String,
        url: String,
    }

    impl TestDb {
        async fn create() -> Option<Self> {
            let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
                eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
                return None;
            };
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_docs_db_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let url = PgConnectOptions::from_str(&base)
                .unwrap()
                .database(&name)
                .to_url_lossy()
                .to_string();
            Some(Self { admin, name, url })
        }

        async fn close(self) {
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    fn modules() -> Vec<ModuleSpec> {
        vec![omz_identity::spec(), omz_people::spec(), crate::spec()]
    }

    /// A migrated state with the people above and the membership lookup installed.
    async fn app(test_db: &TestDb, config: Config) -> AppState {
        let state = AppState::new(config, modules(), setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&test_db.url).await.unwrap())
            .await
            .unwrap();
        state.set_membership(membership).unwrap();
        seed_people(state.db().unwrap().pool()).await;
        state
    }

    fn keycloak(url: &str) -> Config {
        Config {
            keycloak: Service {
                url: Some(url.to_owned()),
                admin_user: Some("test-admin".to_owned()),
                admin_password: Some(Secret::new("test-password")),
            },
            ..Config::default()
        }
    }

    fn membership(_: &AppState, person: Uuid) -> MembershipFuture<'_> {
        Box::pin(async move {
            if person == LOST {
                return Err(Error::Unauthorized);
            }
            let groups = if person == ADA {
                vec!["/teams/platform".to_owned(), "/oncall".to_owned()]
            } else {
                Vec::new()
            };
            Ok(Membership {
                email: String::new(),
                groups,
            })
        })
    }

    async fn seed_people(pool: &PgPool) {
        sqlx::query(
            "INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering'), ($2, 'Operations')",
        )
        .bind(ENG)
        .bind(OPS)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name, department_id, active) \
             SELECT id, lower(name) || '@example.org', name, dept, active \
             FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::bool[]) AS t(id, name, dept, active)",
        )
        .bind(vec![ADA, BOB, CAROL, ROOT, GONE, LOST])
        .bind(vec!["Ada", "Bob", "Carol", "Root", "Gone", "Lost"])
        .bind(vec![Some(ENG), Some(ENG), None, None, Some(ENG), None])
        .bind(vec![true, true, true, true, false, true])
        .execute(pool)
        .await
        .unwrap();
    }

    /// Serves the token endpoint and the group list (Platform under /teams, On call at the top, one department),
    /// counting group list reads.
    struct FakeKeycloak {
        url: String,
        lists: Arc<AtomicUsize>,
        task: JoinHandle<()>,
    }

    impl FakeKeycloak {
        async fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let lists = Arc::new(AtomicUsize::new(0));
            let app = Router::new()
                .route(
                    "/kc/realms/master/protocol/openid-connect/token",
                    post(kc_token),
                )
                .route("/kc/admin/realms/omz/groups", get(kc_groups))
                .with_state(Arc::clone(&lists));
            let task = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            Self {
                url: format!("http://{address}/kc"),
                lists,
                task,
            }
        }

        fn lists(&self) -> usize {
            self.lists.load(Ordering::SeqCst)
        }
    }

    impl Drop for FakeKeycloak {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn kc_token() -> Json<Value> {
        Json(json!({"access_token": "test-token", "expires_in": 3600}))
    }

    async fn kc_groups(State(lists): State<Arc<AtomicUsize>>) -> Json<Value> {
        lists.fetch_add(1, Ordering::SeqCst);
        Json(json!([
            {"id": Uuid::from_u128(0x2ff), "name": "teams", "path": "/teams"},
            {"id": PLATFORM, "name": "Platform", "path": "/teams/platform"},
            {"id": ONCALL, "name": "On call", "path": "/oncall"},
            {"id": Uuid::from_u128(0x3ff), "name": "Engineering", "path": "/departments/engineering"},
        ]))
    }

    /// An address nothing listens on.
    async fn closed_url() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        format!("http://{address}/kc")
    }

    fn user(id: Uuid, roles: &[&str]) -> Actor {
        Actor::User {
            id,
            email: String::new(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    async fn caller(state: &AppState, id: Uuid, roles: &[&str]) -> Caller {
        Caller::resolve(state, &user(id, roles), Origin::Direct)
            .await
            .unwrap()
    }

    fn body<T>(result: omz_core::Result<T>) -> Result<T, ErrorBody> {
        result.map_err(|error| error.body())
    }

    fn keys(keys: &[&str]) -> Vec<String> {
        keys.iter().map(|key| (*key).to_owned()).collect()
    }

    fn department(id: Uuid) -> String {
        unit_key(UnitKind::Department, id)
    }

    fn team(id: Uuid) -> String {
        unit_key(UnitKind::Team, id)
    }

    fn group(id: Uuid) -> String {
        unit_key(UnitKind::Group, id)
    }

    const V1_SEED: &str = "\
        INSERT INTO omz.people (id, email, name) VALUES ('018f0000-0000-7000-8000-000000000001', 'v1@example.org', 'V1');
        INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', 'eng-docs', 'Eng', 'members', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_space_members (space_id, person_id, level) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', '018f0000-0000-7000-8000-000000000001', 'read');
        INSERT INTO omz.docs_space_groups (space_id, group_key, level) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', 'eng', 'write');
        INSERT INTO omz.docs_pages (id, space_id, position, title, content, created_by, updated_by) VALUES
          ('018f0000-0000-7000-8000-0000000000b1', '018f0000-0000-7000-8000-0000000000a1', 1, 'Home', '{\"type\":\"doc\"}',
           '018f0000-0000-7000-8000-000000000001', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id) VALUES
          ('018f0000-0000-7000-8000-0000000000b1', 1, 'Home', '{}', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_comments (id, page_id, body, author_id) VALUES
          ('018f0000-0000-7000-8000-0000000000c1', '018f0000-0000-7000-8000-0000000000b1', 'hi', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_attachments (id, page_id, file_name, content_type, bytes, uploaded_by) VALUES
          ('018f0000-0000-7000-8000-0000000000e1', '018f0000-0000-7000-8000-0000000000b1', 'a.txt', 'text/plain', '\\x6869',
           '018f0000-0000-7000-8000-000000000001');";

    #[tokio::test]
    async fn the_schema_migrates_over_a_seeded_v1_database_and_keeps_its_rows() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let db = Db::connect(&test_db.url).await.unwrap();
        let specs = modules();
        let all: Vec<&Migrator> = iter::once(&omz_core::MIGRATOR)
            .chain(specs.iter().filter_map(|spec| spec.migrator))
            .collect();
        let docs = crate::spec().migrator.unwrap();
        let v1 = Migrator::with_migrations(
            docs.iter()
                .filter(|migration| migration.version < 8002)
                .cloned()
                .collect(),
        );
        let mut first: Vec<&Migrator> =
            all.iter().copied().filter(|m| !ptr::eq(*m, docs)).collect();
        first.push(&v1);
        run_migrations(&db, &first).await.unwrap();
        sqlx::raw_sql(V1_SEED).execute(db.pool()).await.unwrap();
        run_migrations(&db, &all).await.unwrap();
        run_migrations(&db, &all).await.unwrap();
        let counts: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM omz.docs_v1_spaces), (SELECT count(*) FROM omz.docs_v1_space_groups), \
                    (SELECT count(*) FROM omz.docs_v1_pages), (SELECT count(*) FROM omz.docs_v1_comments), \
                    (SELECT count(*) FROM omz.docs_v1_attachments), (SELECT count(*) FROM omz.docs_spaces)",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(counts, (1, 1, 1, 1, 1, 0));
        db.pool().close().await;
        test_db.close().await;
    }

    fn unix_ms(id: Uuid) -> u64 {
        let mut ms = [0; 8];
        ms[2..].copy_from_slice(&id.as_bytes()[..6]);
        u64::from_be_bytes(ms)
    }

    #[tokio::test]
    async fn uuid_v7_ids_rise_on_a_connection_even_when_the_clock_falls_behind() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let db = Db::connect(&test_db.url).await.unwrap();
        let specs = modules();
        let all: Vec<&Migrator> = iter::once(&omz_core::MIGRATOR)
            .chain(specs.iter().filter_map(|spec| spec.migrator))
            .collect();
        run_migrations(&db, &all).await.unwrap();
        let mut conn = db.pool().acquire().await.unwrap();
        let batch = "SELECT omz.docs_uuid_v7() FROM generate_series(1, 5000)";
        let mut ids: Vec<Uuid> = sqlx::query_scalar(batch)
            .fetch_all(&mut *conn)
            .await
            .unwrap();
        ids.extend(
            sqlx::query_scalar::<_, Uuid>(batch)
                .fetch_all(&mut *conn)
                .await
                .unwrap(),
        );
        let now = u64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap();
        for id in &ids {
            assert_eq!(
                (id.get_version_num(), id.get_variant()),
                (7, Variant::RFC4122),
                "{id}"
            );
            assert!(unix_ms(*id).abs_diff(now) < 60_000, "{id}");
        }
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
        let ahead = (now + 3_600_000) * 4096;
        sqlx::query("SELECT set_config('omz_docs.uuid_v7_tick', $1, false)")
            .bind(ahead.to_string())
            .execute(&mut *conn)
            .await
            .unwrap();
        let next: [Uuid; 2] = [
            sqlx::query_scalar("SELECT omz.docs_uuid_v7()")
                .fetch_one(&mut *conn)
                .await
                .unwrap(),
            sqlx::query_scalar("SELECT omz.docs_uuid_v7()")
                .fetch_one(&mut *conn)
                .await
                .unwrap(),
        ];
        let ticks = next.map(|id| {
            (
                unix_ms(id),
                u16::from_be_bytes([id.as_bytes()[6], id.as_bytes()[7]]) & 0x0fff,
            )
        });
        assert_eq!(ticks, [(now + 3_600_000, 1), (now + 3_600_000, 2)]);
        drop(conn);
        db.pool().close().await;
        test_db.close().await;
    }

    #[tokio::test]
    async fn trigram_indexes_exist_only_where_pg_trgm_can_be_installed() {
        for blocked in [false, true] {
            let Some(test_db) = TestDb::create().await else {
                return;
            };
            let db = Db::connect(&test_db.url).await.unwrap();
            if blocked {
                sqlx::raw_sql(
                    "CREATE SCHEMA omz; \
                     CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'",
                )
                .execute(db.pool())
                .await
                .unwrap();
            }
            let specs = modules();
            let all: Vec<&Migrator> = iter::once(&omz_core::MIGRATOR)
                .chain(specs.iter().filter_map(|spec| spec.migrator))
                .collect();
            run_migrations(&db, &all).await.unwrap();
            let found: (Option<String>, i64) = sqlx::query_as(
                "SELECT omz.docs_trgm_schema(), \
                        (SELECT count(*) FROM pg_indexes WHERE schemaname = 'omz' AND indexname LIKE 'docs%trgm%')",
            )
            .fetch_one(db.pool())
            .await
            .unwrap();
            let want = if blocked {
                (None, 0)
            } else {
                (Some("omz".to_owned()), 3)
            };
            assert_eq!(found, want, "blocked={blocked}");
            db.pool().close().await;
            test_db.close().await;
        }
    }

    #[tokio::test]
    async fn callers_carry_their_people_group_and_role_keys() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let key = Actor::ApiKey {
            key_id: Uuid::from_u128(0x5e),
            owner: ADA,
            scopes: keys(&["docs:read"]),
        };
        let refused = Err(verified_required().body());
        let cases = [
            (
                user(ADA, &RW),
                Ok(vec![
                    department(ENG),
                    "everyone".to_owned(),
                    group(ONCALL),
                    person_key(ADA),
                    "role:docs:read".to_owned(),
                    "role:docs:write".to_owned(),
                    team(PLATFORM),
                ]),
            ),
            (
                key,
                Ok(vec![
                    department(ENG),
                    "everyone".to_owned(),
                    group(ONCALL),
                    person_key(ADA),
                    "role:docs:read".to_owned(),
                    team(PLATFORM),
                ]),
            ),
            (
                user(CAROL, &[]),
                Ok(vec!["everyone".to_owned(), person_key(CAROL)]),
            ),
            (
                user(LOST, &[]),
                Ok(vec!["everyone".to_owned(), person_key(LOST)]),
            ),
            (user(GONE, &RW), refused.clone()),
            (user(NOBODY, &RW), refused.clone()),
            (Actor::Anonymous, refused.clone()),
            (Actor::Setup, refused),
        ];
        for (actor, want) in cases {
            let got = Caller::resolve(&state, &actor, Origin::Direct).await;
            assert_eq!(body(got.map(|c| c.keys().to_vec())), want, "{actor:?}");
        }
        test_db.close().await;
    }

    #[tokio::test]
    async fn callers_tell_who_they_are_and_what_they_may_do() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let key_id = Uuid::from_u128(0x5e);
        let key = |owner, scopes: &[&str]| Actor::ApiKey {
            key_id,
            owner,
            scopes: keys(scopes),
        };
        let resolve =
            async |actor: Actor, origin| Caller::resolve(&state, &actor, origin).await.unwrap();
        let ada = resolve(user(ADA, &RW), Origin::Direct).await;
        let agent = resolve(key(ADA, &["docs:read"]), Origin::Agent).await;
        let root = resolve(user(ROOT, &["admin"]), Origin::Direct).await;
        let root_key = resolve(key(ROOT, &["admin"]), Origin::Direct).await;
        let docs_admin = resolve(user(BOB, &["docs:admin"]), Origin::Direct).await;
        let forbidden = |permission: &str| {
            Err(Error::Forbidden {
                permission: permission.to_owned(),
            }
            .body())
        };
        let cases = [
            (&ada, (false, false, false, None), (Ok(()), Ok(()))),
            (
                &agent,
                (false, false, true, Some(key_id)),
                (Ok(()), forbidden("docs:write")),
            ),
            (&root, (true, true, false, None), (Ok(()), Ok(()))),
            (
                &root_key,
                (false, true, false, Some(key_id)),
                (Ok(()), Ok(())),
            ),
            (
                &docs_admin,
                (false, true, false, None),
                (forbidden("docs:read"), forbidden("docs:write")),
            ),
        ];
        for (caller, facts, gates) in cases {
            let seen = (
                caller.super_admin(),
                caller.docs_admin(),
                caller.via_agent(),
                caller.api_key_id(),
            );
            assert_eq!(seen, facts, "{caller:?}");
            let opened = (
                body(caller.read().map(|_| ())),
                body(caller.write().map(|_| ())),
            );
            assert_eq!(opened, gates, "{caller:?}");
        }
        assert_eq!((ada.person_id(), ada.actor()), (ADA, &user(ADA, &RW)));
        let principals = ada.principals();
        assert_eq!(
            (
                principals.person_id,
                principals.email.as_str(),
                principals.name.as_str()
            ),
            (ADA, "ada@example.org", "Ada")
        );
        assert_eq!(
            principals.keys,
            [department(ENG), "everyone".to_owned(), person_key(ADA)]
        );
        test_db.close().await;
    }

    #[tokio::test]
    async fn principals_are_reused_until_forgotten_or_read_fresh() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let pool = state.db().unwrap().pool().clone();
        let set_active = async |active: bool| {
            sqlx::query("UPDATE omz.people SET active = $2 WHERE id = $1")
                .bind(ADA)
                .bind(active)
                .execute(&pool)
                .await
                .unwrap();
        };
        let ada = user(ADA, &RW);
        let resolves = async || Caller::resolve(&state, &ada, Origin::Direct).await.is_ok();
        assert!(resolves().await);
        assert_eq!(kc.lists(), 1);
        set_active(false).await;
        assert!(resolves().await, "cached principals are reused");
        assert!(Caller::reader(&state, ADA).await.unwrap().is_some());
        let fresh = Caller::resolve_fresh(&state, &ada, Origin::Direct).await;
        assert_eq!(body(fresh.map(|_| ())), Err(verified_required().body()));
        assert!(
            !resolves().await,
            "a fresh read replaces the cached principals"
        );
        set_active(true).await;
        assert!(resolves().await);
        assert_eq!(kc.lists(), 1, "the group directory is reused");
        set_active(false).await;
        forget_principals(&state);
        assert!(!resolves().await, "forgotten principals are read again");
        set_active(true).await;
        assert!(resolves().await);
        assert_eq!(kc.lists(), 2, "a forgotten directory is read again");
        test_db.close().await;
    }

    #[tokio::test]
    async fn readers_are_people_as_themselves() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let root = Caller::reader(&state, ROOT).await.unwrap().unwrap();
        assert_eq!(
            root.actor(),
            &Actor::User {
                id: ROOT,
                email: "root@example.org".to_owned(),
                roles: Vec::new()
            }
        );
        assert_eq!(root.keys(), ["everyone".to_owned(), person_key(ROOT)]);
        assert!(!root.super_admin() && !root.via_agent());
        for nobody in [GONE, NOBODY] {
            assert!(
                Caller::reader(&state, nobody).await.unwrap().is_none(),
                "{nobody}"
            );
        }
        test_db.close().await;
    }

    #[tokio::test]
    async fn without_a_readable_identity_provider_teams_and_groups_confer_nothing() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        for config in [Config::default(), keycloak(&closed_url().await)] {
            let state = app(&test_db, config).await;
            let ada = caller(&state, ADA, &[]).await;
            assert_eq!(
                ada.keys(),
                [department(ENG), "everyone".to_owned(), person_key(ADA)]
            );
            assert_eq!(principals::directory(&state).await.unit(PLATFORM), None);
            sqlx::raw_sql("DELETE FROM omz.people; DELETE FROM omz.people_departments")
                .execute(state.db().unwrap().pool())
                .await
                .unwrap();
        }
        test_db.close().await;
    }

    #[tokio::test]
    async fn new_grants_must_name_someone_who_exists() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let unknown = |bad: &[String]| Err(unknown_principals(bad).body());
        let cases = [
            (keys(&["everyone", "role:anything"]), Ok(())),
            (
                vec![
                    person_key(ADA),
                    department(ENG),
                    department(OPS),
                    team(PLATFORM),
                    group(ONCALL),
                ],
                Ok(()),
            ),
            (vec![person_key(GONE)], unknown(&[person_key(GONE)])),
            (vec![person_key(NOBODY)], unknown(&[person_key(NOBODY)])),
            (vec![department(NOBODY)], unknown(&[department(NOBODY)])),
            (
                vec![
                    group(PLATFORM),
                    team(ONCALL),
                    team(NOBODY),
                    "everyone".to_owned(),
                ],
                unknown(&[group(PLATFORM), team(ONCALL), team(NOBODY)]),
            ),
            (
                vec![format!("person:{}", ADA.simple()), "Everyone".to_owned()],
                Err(
                    principal_form(&[format!("person:{}", ADA.simple()), "Everyone".to_owned()])
                        .body(),
                ),
            ),
            (Vec::new(), Ok(())),
        ];
        for (keys, want) in cases {
            let got = principals::validate(&mut conn, &state, &keys).await;
            assert_eq!(body(got), want, "{keys:?}");
        }
        let acl = grants::new_acl(&mut conn, &[(person_key(GONE), Level::View)], None)
            .await
            .unwrap();
        let kept = [
            (person_key(GONE), Level::Edit),
            ("everyone".to_owned(), Level::View),
        ];
        let check = [
            (Some(acl), kept.to_vec(), Ok(())),
            (
                None,
                vec![(person_key(GONE), Level::View)],
                unknown(&[person_key(GONE)]),
            ),
            (
                Some(acl),
                vec![(person_key(NOBODY), Level::View)],
                unknown(&[person_key(NOBODY)]),
            ),
        ];
        for (acl, grants, want) in check {
            let got = grants::check_new(&mut conn, &state, acl, &grants).await;
            assert_eq!(body(got), want, "{acl:?} {grants:?}");
        }
        drop(conn);
        test_db.close().await;
    }

    async fn new_space(conn: &mut PgConnection, key: &str, acl: Uuid, owner: Option<Uuid>) -> Uuid {
        let kind = if key.starts_with('~') {
            "personal"
        } else {
            "team"
        };
        sqlx::query_scalar(
            "INSERT INTO omz.docs_spaces (key, name, kind, acl_id, owner_id) VALUES ($1, $1, $2, $3, $4) RETURNING id",
        )
        .bind(key)
        .bind(kind)
        .bind(acl)
        .bind(owner)
        .fetch_one(conn)
        .await
        .unwrap()
    }

    /// A page of `space` on the space's list, or on its own list `own`.
    async fn new_page(conn: &mut PgConnection, space: Uuid, own: Option<Uuid>) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO omz.docs_pages (space_id, position, acl_id, own_acl) \
             SELECT s.id, 'a', coalesce($2, s.acl_id), $2 IS NOT NULL FROM omz.docs_spaces s WHERE s.id = $1 \
             RETURNING id",
        )
        .bind(space)
        .bind(own)
        .fetch_one(conn)
        .await
        .unwrap()
    }

    async fn new_acl(conn: &mut PgConnection, grants: &[(String, Level)]) -> Uuid {
        grants::new_acl(conn, grants, None).await.unwrap()
    }

    fn grant(principal: &str, kind: &str, label: &str, level: Level) -> Grant {
        Grant {
            principal: principal.to_owned(),
            kind: kind.to_owned(),
            value: principal
                .strip_prefix(kind)
                .and_then(|rest| rest.strip_prefix(':'))
                .map(str::to_owned),
            label: label.to_owned(),
            level,
            person: None,
            member_count: None,
            gone: None,
        }
    }

    fn ada_grant() -> Grant {
        let ada = Person {
            id: ADA,
            email: "ada@example.org".to_owned(),
            name: "Ada".to_owned(),
            avatar_url: None,
        };
        Grant {
            person: Some(ada),
            ..grant(&person_key(ADA), "person", "Ada", Level::Admin)
        }
    }

    fn ops(gone: Option<bool>) -> Grant {
        Grant {
            member_count: Some(0),
            gone,
            ..grant(&department(OPS), "department", "Operations", Level::Comment)
        }
    }

    fn everyone(level: Level) -> Grant {
        Grant {
            member_count: Some(5),
            ..grant("everyone", "everyone", "Everyone", level)
        }
    }

    #[tokio::test]
    async fn access_lists_hold_exactly_their_grants_with_current_labels() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let first = [
            ("everyone".to_owned(), Level::View),
            (person_key(ADA), Level::Admin),
            (department(ENG), Level::Edit),
            (department(OPS), Level::Comment),
            (team(PLATFORM), Level::Comment),
            (group(PLATFORM), Level::View),
            ("role:ops".to_owned(), Level::View),
        ];
        let acl = grants::new_acl(&mut conn, &first, Some(BOB)).await.unwrap();
        let ada_grant = ada_grant();
        let listed = [
            ada_grant.clone(),
            Grant {
                member_count: Some(2),
                ..grant(&department(ENG), "department", "Engineering", Level::Edit)
            },
            ops(None),
            grant(&team(PLATFORM), "team", "Platform", Level::Comment),
            everyone(Level::View),
            Grant {
                gone: Some(true),
                ..grant(&group(PLATFORM), "group", "", Level::View)
            },
            grant("role:ops", "role", "ops", Level::View),
        ];
        assert_eq!(grants::list(&mut conn, &state, acl).await.unwrap(), listed);
        sqlx::query("DELETE FROM omz.people_departments WHERE id = $1")
            .bind(OPS)
            .execute(&mut *conn)
            .await
            .unwrap();
        let ops_now = grants::list(&mut conn, &state, acl).await.unwrap();
        assert_eq!(
            ops_now.into_iter().find(|g| g.principal == department(OPS)),
            Some(ops(Some(true)))
        );
        let second = [
            ("everyone".to_owned(), Level::Comment),
            (person_key(ADA), Level::Admin),
        ];
        grants::replace(&mut conn, acl, &second, Some(CAROL))
            .await
            .unwrap();
        assert_eq!(
            grants::list(&mut conn, &state, acl).await.unwrap(),
            [ada_grant, everyone(Level::Comment)]
        );
        let rows: Vec<(String, i16, Option<Uuid>)> = sqlx::query_as(
            "SELECT principal, level, granted_by FROM omz.docs_acl_grants WHERE acl_id = $1 ORDER BY principal",
        )
        .bind(acl)
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                ("everyone".to_owned(), 2, Some(CAROL)),
                (person_key(ADA), 4, Some(BOB))
            ]
        );
        drop(conn);
        test_db.close().await;
    }

    #[tokio::test]
    async fn personal_spaces_take_no_grants_and_team_spaces_start_from_defaults() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let mine = [(person_key(ADA), Level::Admin)];
        let personal_acl = new_acl(&mut conn, &mine).await;
        let personal = new_space(&mut conn, "~ada", personal_acl, Some(ADA)).await;
        let team_acl = new_acl(&mut conn, &[]).await;
        let team_space = new_space(&mut conn, "ENG", team_acl, None).await;
        let everyone = ("everyone".to_owned(), Level::View);
        let cases = [
            (personal, mine.to_vec(), Ok(())),
            (personal, Vec::new(), Ok(())),
            (
                personal,
                vec![mine[0].clone(), everyone.clone()],
                Err(personal_private().body()),
            ),
            (
                personal,
                vec![(person_key(BOB), Level::View)],
                Err(personal_private().body()),
            ),
            (team_space, vec![everyone.clone()], Ok(())),
            (NOBODY, vec![everyone], Ok(())),
        ];
        for (space, grants, want) in cases {
            let got = grants::check_private(&mut conn, space, &grants).await;
            assert_eq!(body(got), want, "{space} {grants:?}");
        }
        let defaults = [
            (
                ADA,
                vec![
                    ("everyone".to_owned(), Level::View),
                    (person_key(ADA), Level::Admin),
                    (department(ENG), Level::Edit),
                ],
            ),
            (
                CAROL,
                vec![
                    ("everyone".to_owned(), Level::View),
                    (person_key(CAROL), Level::Admin),
                ],
            ),
        ];
        for (person, want) in defaults {
            let who = caller(&state, person, &RW).await;
            assert_eq!(grants::space_defaults(&who), want, "{person}");
        }
        drop(conn);
        test_db.close().await;
    }

    /// ENG: everyone view, Bob admin.
    /// It holds a page on its list, one on its own list (Ada edit) and one in the trash.
    /// ARCH is archived, everyone edit. HID is hidden and DEL deleted, both everyone view.
    /// RESTR is Bob view; its one page is on its own list (Carol view).
    /// ARCH, HID, DEL and Ada's personal space hold one page each.
    struct World {
        eng: Uuid,
        eng_acl: Uuid,
        ada_acl: Uuid,
        inherit: Uuid,
        restricted: Uuid,
        trashed: Uuid,
        archived: Uuid,
        personal: Uuid,
        hidden: Uuid,
        deleted: Uuid,
        shy: Uuid,
        arch: Uuid,
        arch_acl: Uuid,
    }

    async fn exec(conn: &mut PgConnection, sql: &'static str, id: Uuid) {
        sqlx::query(sql).bind(id).execute(conn).await.unwrap();
    }

    async fn space_page(
        conn: &mut PgConnection,
        key: &str,
        grants: &[(String, Level)],
        owner: Option<Uuid>,
    ) -> (Uuid, Uuid, Uuid) {
        let acl = new_acl(&mut *conn, grants).await;
        let space = new_space(&mut *conn, key, acl, owner).await;
        let page = new_page(&mut *conn, space, None).await;
        (space, acl, page)
    }

    /// Ada's personal space, HID, DEL and RESTR, one page each.
    async fn elsewhere(conn: &mut PgConnection) -> [Uuid; 4] {
        let view = [("everyone".to_owned(), Level::View)];
        let mine = [(person_key(ADA), Level::Admin)];
        let (_, _, personal) = space_page(&mut *conn, "~ada", &mine, Some(ADA)).await;
        let (hid, _, hidden) = space_page(&mut *conn, "HID", &view, None).await;
        exec(
            &mut *conn,
            "UPDATE omz.docs_spaces SET hidden_at = now() WHERE id = $1",
            hid,
        )
        .await;
        let (del, _, deleted) = space_page(&mut *conn, "DEL", &view, None).await;
        exec(
            &mut *conn,
            "UPDATE omz.docs_spaces SET deleted_at = now() WHERE id = $1",
            del,
        )
        .await;
        let restr_acl = new_acl(&mut *conn, &[(person_key(BOB), Level::View)]).await;
        let restr = new_space(&mut *conn, "RESTR", restr_acl, None).await;
        let carol_acl = new_acl(&mut *conn, &[(person_key(CAROL), Level::View)]).await;
        let shy = new_page(&mut *conn, restr, Some(carol_acl)).await;
        [personal, hidden, deleted, shy]
    }

    async fn world(state: &AppState) -> World {
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let view = [("everyone".to_owned(), Level::View)];
        let eng_grants = [view[0].clone(), (person_key(BOB), Level::Admin)];
        let (eng, eng_acl, inherit) = space_page(&mut conn, "ENG", &eng_grants, None).await;
        let ada_acl = new_acl(&mut conn, &[(person_key(ADA), Level::Edit)]).await;
        let restricted = new_page(&mut conn, eng, Some(ada_acl)).await;
        let trashed = new_page(&mut conn, eng, None).await;
        exec(
            &mut conn,
            "UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1",
            trashed,
        )
        .await;
        let edit = [("everyone".to_owned(), Level::Edit)];
        let (arch, arch_acl, archived) = space_page(&mut conn, "ARCH", &edit, None).await;
        exec(
            &mut conn,
            "UPDATE omz.docs_spaces SET archived_at = now() WHERE id = $1",
            arch,
        )
        .await;
        let [personal, hidden, deleted, shy] = elsewhere(&mut conn).await;
        World {
            eng,
            eng_acl,
            ada_acl,
            inherit,
            restricted,
            trashed,
            archived,
            personal,
            hidden,
            deleted,
            shy,
            arch,
            arch_acl,
        }
    }

    struct Cast {
        ada: Caller,
        bob: Caller,
        carol: Caller,
        root: Caller,
    }

    async fn cast(state: &AppState) -> Cast {
        Cast {
            ada: caller(state, ADA, &RW).await,
            bob: caller(state, BOB, &RW).await,
            carol: caller(state, CAROL, &RW).await,
            root: caller(state, ROOT, &["admin"]).await,
        }
    }

    type Seen = Result<(Level, bool, bool), ErrorBody>;

    fn seen(access: omz_core::Result<PageAccess>) -> Seen {
        body(access.map(|a| (a.level, a.break_glass, a.sees_all)))
    }

    #[tokio::test]
    async fn page_levels_follow_the_governing_list_and_the_admin_overrides() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let w = world(&state).await;
        let Cast {
            ada,
            bob,
            carol,
            root,
        } = cast(&state).await;
        let gone: Seen = Err(page_not_found().body());
        let cases = [
            (&ada, w.inherit, Ok((Level::View, false, false))),
            (&ada, w.restricted, Ok((Level::Edit, false, false))),
            (&ada, w.trashed, gone.clone()),
            (&ada, w.archived, Ok((Level::Edit, false, false))),
            (&ada, w.personal, Ok((Level::Admin, false, true))),
            (&ada, w.hidden, gone.clone()),
            (&ada, w.deleted, gone.clone()),
            (&ada, NOBODY, gone.clone()),
            (&bob, w.inherit, Ok((Level::Admin, false, true))),
            (&bob, w.restricted, Ok((Level::Admin, false, true))),
            (&bob, w.personal, gone.clone()),
            (&carol, w.restricted, gone.clone()),
            (&carol, w.shy, Ok((Level::View, false, false))),
            (&root, w.inherit, Ok((Level::Admin, false, true))),
            (&root, w.restricted, Ok((Level::Admin, true, true))),
            (&root, w.shy, Ok((Level::Admin, true, true))),
            (&root, w.personal, gone.clone()),
            (&root, w.hidden, gone),
        ];
        for (who, page, want) in cases {
            let mut tx = db::begin(&state).await.unwrap();
            let mut snapshot = db::snapshot(&state).await.unwrap();
            let ways = [
                seen(acl::page(&state, who, page).await),
                seen(acl::page_on(&mut snapshot, who, page).await),
                seen(acl::page_in(&mut tx, who, page).await),
                seen(acl::page_for_update_in(&mut tx, who, page).await),
            ];
            assert_eq!(
                ways,
                [want.clone(), want.clone(), want.clone(), want],
                "{} on {page}",
                who.person_id()
            );
        }
        test_db.close().await;
    }

    #[tokio::test]
    async fn page_access_names_the_page_and_its_state() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let w = world(&state).await;
        let Cast { ada, .. } = cast(&state).await;
        let restricted = acl::page(&state, &ada, w.restricted).await.unwrap();
        let want = PageAccess {
            page_id: w.restricted,
            space_id: w.eng,
            space_key: "ENG".to_owned(),
            parent_id: None,
            acl_id: w.ada_acl,
            own_acl: true,
            trashed: false,
            archived: false,
            level: Level::Edit,
            break_glass: false,
            sees_all: false,
        };
        assert_eq!(restricted, want);
        let mut tx = db::begin(&state).await.unwrap();
        let trashed = [
            acl::page_any(&state, &ada, w.trashed).await.unwrap(),
            acl::page_any_in(&mut tx, &ada, w.trashed).await.unwrap(),
        ];
        for access in trashed {
            assert_eq!(
                (access.trashed, access.acl_id, access.own_acl),
                (true, w.eng_acl, false)
            );
            assert_eq!(body(acl::untrashed(access)), Err(page_not_found().body()));
        }
        let archived = acl::page(&state, &ada, w.archived).await.unwrap();
        assert_eq!((archived.archived, archived.space_id), (true, w.arch));
        assert_eq!(body(archived.require(Level::View).map(|_| ())), Ok(()));
        assert_eq!(
            body(archived.require(Level::Edit).map(|_| ())),
            Err(archived_error().body())
        );
        test_db.close().await;
    }

    type SpaceSeen = Result<(Option<Level>, bool), ErrorBody>;

    #[tokio::test]
    async fn spaces_answer_to_a_space_grant_or_one_visible_page() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let w = world(&state).await;
        let Cast {
            ada,
            bob,
            carol,
            root,
        } = cast(&state).await;
        let gone: SpaceSeen = Err(space_not_found().body());
        let cases = [
            (&ada, "ENG", Ok((Some(Level::View), false))),
            (&bob, "ENG", Ok((Some(Level::Admin), true))),
            (&root, "ENG", Ok((Some(Level::Admin), true))),
            (&carol, "RESTR", Ok((None, false))),
            (&ada, "RESTR", gone.clone()),
            (&bob, "RESTR", Ok((Some(Level::View), false))),
            (&root, "RESTR", Ok((Some(Level::Admin), true))),
            (&ada, "~ada", Ok((Some(Level::Admin), true))),
            (&bob, "~ada", gone.clone()),
            (&root, "~ada", gone.clone()),
            (&ada, "ARCH", Ok((Some(Level::Edit), false))),
            (&ada, "HID", gone.clone()),
            (&ada, "DEL", gone.clone()),
            (&ada, "NOPE", gone),
        ];
        for (who, key, want) in cases {
            let mut tx = db::begin(&state).await.unwrap();
            let ways = [
                body(
                    acl::space(&state, who, key)
                        .await
                        .map(|s| (s.level, s.sees_all)),
                ),
                body(
                    acl::space_in(&mut tx, who, key)
                        .await
                        .map(|s| (s.level, s.sees_all)),
                ),
            ];
            assert_eq!(ways, [want.clone(), want], "{} on {key}", who.person_id());
        }
        let arch = acl::space(&state, &ada, "ARCH").await.unwrap();
        let want = SpaceAccess {
            space_id: w.arch,
            key: "ARCH".to_owned(),
            acl_id: w.arch_acl,
            kind: "team".to_owned(),
            archived: true,
            level: Some(Level::Edit),
            sees_all: false,
        };
        assert_eq!(arch, want);
        assert_eq!(
            body(arch.require(Level::Edit).map(|_| ())),
            Err(archived_error().body())
        );
        let personal = acl::space(&state, &ada, "~ada").await.unwrap();
        assert_eq!(
            (personal.kind.as_str(), personal.archived),
            ("personal", false)
        );
        let carol_restr = acl::space(&state, &carol, "RESTR").await.unwrap();
        assert_eq!(
            body(carol_restr.require(Level::View).map(|_| ())),
            Err(level_required(Level::View).body())
        );
        test_db.close().await;
    }

    /// A transaction that gives up on a row lock after 200 ms.
    async fn impatient(state: &AppState) -> Tx {
        let mut tx = state.db().unwrap().pool().begin().await.unwrap();
        sqlx::query("SET LOCAL lock_timeout = '200ms'")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx
    }

    async fn can_change(state: &AppState, acl: Uuid) -> bool {
        acl::hold_for_change(&mut impatient(state).await, acl)
            .await
            .is_ok()
    }

    async fn can_hold(state: &AppState, acl: Uuid) -> bool {
        acl::hold_acls(&mut impatient(state).await, &[acl])
            .await
            .is_ok()
    }

    async fn can_share_row(state: &AppState, page: Uuid) -> bool {
        sqlx::query("SELECT 1 FROM omz.docs_pages WHERE id = $1 FOR SHARE")
            .bind(page)
            .execute(&mut *impatient(state).await)
            .await
            .is_ok()
    }

    #[tokio::test]
    async fn levels_decided_in_a_transaction_hold_until_it_ends() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let w = world(&state).await;
        let Cast { ada, .. } = cast(&state).await;
        let free = [
            can_change(&state, w.eng_acl).await,
            can_change(&state, w.ada_acl).await,
        ];
        assert_eq!(free, [true, true]);
        let mut tx = db::begin(&state).await.unwrap();
        acl::page_in(&mut tx, &ada, w.restricted).await.unwrap();
        let shared = [
            can_change(&state, w.eng_acl).await,
            can_change(&state, w.ada_acl).await,
            can_hold(&state, w.ada_acl).await,
            can_share_row(&state, w.restricted).await,
        ];
        assert_eq!(shared, [false, false, true, true]);
        tx.rollback().await.unwrap();
        let mut tx = db::begin(&state).await.unwrap();
        acl::page_for_update_in(&mut tx, &ada, w.restricted)
            .await
            .unwrap();
        let updating = [
            can_change(&state, w.ada_acl).await,
            can_share_row(&state, w.restricted).await,
        ];
        assert_eq!(updating, [false, false]);
        tx.rollback().await.unwrap();
        let mut tx = db::begin(&state).await.unwrap();
        acl::space_in(&mut tx, &ada, "ENG").await.unwrap();
        assert_eq!(
            [
                can_change(&state, w.eng_acl).await,
                can_change(&state, w.ada_acl).await
            ],
            [false, true]
        );
        tx.rollback().await.unwrap();
        let mut tx = db::begin(&state).await.unwrap();
        acl::hold_for_change(&mut tx, w.eng_acl).await.unwrap();
        assert_eq!(
            [
                can_hold(&state, w.eng_acl).await,
                can_hold(&state, w.ada_acl).await
            ],
            [false, true]
        );
        tx.rollback().await.unwrap();
        test_db.close().await;
    }

    #[tokio::test]
    async fn writes_wait_three_seconds_for_a_lock_and_snapshots_read_one_moment() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let setting = "SELECT current_setting('lock_timeout'), current_setting('transaction_isolation'), \
                       current_setting('transaction_read_only')";
        let mut write = db::begin(&state).await.unwrap();
        let mut read = db::snapshot(&state).await.unwrap();
        let seen: [(String, String, String); 2] = [
            sqlx::query_as(setting)
                .fetch_one(&mut *write)
                .await
                .unwrap(),
            sqlx::query_as(setting).fetch_one(&mut *read).await.unwrap(),
        ];
        let want = |timeout: &str, isolation: &str, read_only: &str| {
            (
                timeout.to_owned(),
                isolation.to_owned(),
                read_only.to_owned(),
            )
        };
        assert_eq!(
            seen,
            [
                want(db::LOCK_TIMEOUT, "read committed", "off"),
                want("0", "repeatable read", "on")
            ]
        );
        write.commit().await.unwrap();
        let after: (String,) = sqlx::query_as("SELECT current_setting('lock_timeout')")
            .fetch_one(state.db().unwrap().pool())
            .await
            .unwrap();
        assert_eq!(after.0, "0", "the timeout ends with the transaction");
        test_db.close().await;
    }

    #[tokio::test]
    async fn break_glass_reads_and_audited_changes_say_who_and_how() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let w = world(&state).await;
        let Cast { ada, root, .. } = cast(&state).await;
        for (who, page) in [
            (&root, w.restricted),
            (&root, w.inherit),
            (&ada, w.restricted),
        ] {
            let access = acl::page(&state, who, page).await.unwrap();
            acl::audit_break_glass(&state, who, &access).await.unwrap();
        }
        let pool = state.db().unwrap().pool().clone();
        let rows: Vec<(Option<Uuid>, String, String, Value)> =
            sqlx::query_as("SELECT actor_id, action, target, data FROM omz.audit_log ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        let read = (
            Some(ROOT),
            "docs.break_glass".to_owned(),
            format!("page:{}", w.restricted),
            json!({"space_id": w.eng}),
        );
        assert_eq!(rows, [read]);
        let key_id = Uuid::from_u128(0x5e);
        let key = Actor::ApiKey {
            key_id,
            owner: ADA,
            scopes: keys(&RW),
        };
        let agent = Caller::resolve(&state, &key, Origin::Agent).await.unwrap();
        let mut tx = db::begin(&state).await.unwrap();
        let mut data = Map::new();
        data.insert("n".to_owned(), json!(1));
        let by_agent = db::audit(&mut tx, &agent, "docs.test", "page:x", data)
            .await
            .unwrap();
        let by_ada = db::audit(&mut tx, &ada, "docs.test", "page:y", Map::new())
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let recorded: Vec<(Uuid, Option<Uuid>, Value)> = sqlx::query_as(
            "SELECT id, actor_id, data FROM omz.audit_log WHERE action = 'docs.test' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let agent_data = json!({"n": 1, "api_key_id": key_id, "via_agent": true});
        assert_eq!(
            recorded,
            [
                (by_agent, Some(ADA), agent_data),
                (by_ada, Some(ADA), json!({}))
            ]
        );
        let mut ada_tag = ada.keys().join("\n").into_bytes();
        ada_tag.push(0);
        let mut root_tag = root.keys().join("\n").into_bytes();
        root_tag.push(1);
        assert_eq!(
            [acl::keys_tag(&ada), acl::keys_tag(&root)],
            [ada_tag, root_tag]
        );
        assert!(ada.keys().len() > 1);
        test_db.close().await;
    }

    fn code<T>(result: omz_core::Result<T>) -> String {
        result.map_or_else(|error| error.body().error.code, |_| "ok".to_owned())
    }

    async fn new_key(conn: &mut PgConnection, owner: Uuid) -> Uuid {
        let id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO omz.access_api_keys (id, token_hash, owner, name, scopes) VALUES ($1, $2, $3, 'k', $4)",
        )
        .bind(id)
        .bind(id.as_bytes().as_slice())
        .bind(owner)
        .bind(keys(&RW))
        .execute(conn)
        .await
        .unwrap();
        id
    }

    /// Ada through a stored API key, as an agent.
    async fn ada_agent(state: &AppState, conn: &mut PgConnection) -> (Uuid, Caller) {
        let key_id = new_key(conn, ADA).await;
        let key = Actor::ApiKey {
            key_id,
            owner: ADA,
            scopes: keys(&RW),
        };
        let agent = Caller::resolve(state, &key, Origin::Agent).await.unwrap();
        (key_id, agent)
    }

    async fn file_row(
        conn: &mut PgConnection,
        id: Uuid,
    ) -> (Option<Uuid>, Option<Uuid>, bool, String) {
        sqlx::query_as(
            "SELECT person_id, api_key_id, via_agent, store FROM omz.docs_files WHERE id = $1",
        )
        .bind(id)
        .fetch_one(conn)
        .await
        .unwrap()
    }

    fn in_dir(dir: &Path) -> Config {
        Config {
            data_dir: dir.to_owned(),
            ..Config::default()
        }
    }

    #[tokio::test]
    async fn files_keep_their_bytes_in_the_store_they_were_saved_to() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let state = app(&test_db, in_dir(dir.path())).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let (key_id, agent) = ada_agent(&state, &mut conn).await;
        let ada = caller(&state, ADA, &RW).await;
        let pg = blobs::save(&mut conn, &state, &agent, "text/plain", b"hello")
            .await
            .unwrap();
        let again = blobs::save(&mut conn, &state, &ada, "text/plain", b"hello")
            .await
            .unwrap();
        assert_eq!(
            (pg.sha256, pg.size_bytes, pg.content_type.as_str(), pg.store),
            (blobs::sha256(b"hello"), 5, "text/plain", StoreKind::Pg)
        );
        assert_eq!(
            (again.sha256, again.store, again.id == pg.id),
            (pg.sha256, StoreKind::Pg, false)
        );
        let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.docs_blobs")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        assert_eq!(stored, 1);
        assert_eq!(
            file_row(&mut conn, pg.id).await,
            (Some(ADA), Some(key_id), true, "pg".to_owned())
        );
        settings::set(&mut *conn, BLOB_STORE, &"fs").await.unwrap();
        let png = b"\x89PNG";
        let fs_file = blobs::save(&mut conn, &state, &ada, "image/png", png)
            .await
            .unwrap();
        assert_eq!((fs_file.store, fs_file.size_bytes), (StoreKind::Fs, 4));
        assert_eq!(
            file_row(&mut conn, fs_file.id).await,
            (Some(ADA), None, false, "fs".to_owned())
        );
        let shard = dir
            .path()
            .join("docs-blobs")
            .join(format!("{:02x}", fs_file.sha256[0]));
        let on_disk = shard.join(hex::encode(fs_file.sha256));
        let names: Vec<_> = std_fs::read_dir(&shard)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(
            names,
            slice::from_ref(&on_disk),
            "no partial file is left behind"
        );
        assert_eq!(std_fs::read(&on_disk).unwrap(), png);
        let loaded = [
            blobs::load(&mut conn, &state, pg.id).await.unwrap(),
            blobs::load(&mut conn, &state, fs_file.id).await.unwrap(),
            blobs::load(&mut conn, &state, NOBODY).await.unwrap(),
        ];
        assert_eq!(
            loaded,
            [
                Some((pg.clone(), b"hello".to_vec())),
                Some((fs_file.clone(), png.to_vec())),
                None
            ]
        );
        let store = BlobStore::of(&state, StoreKind::Fs);
        assert_eq!(store, BlobStore::Fs(dir.path().join("docs-blobs")));
        assert_eq!(
            (store.kind(), BlobStore::Pg.kind()),
            (StoreKind::Fs, StoreKind::Pg)
        );
        drop(conn);
        test_db.close().await;
    }

    #[tokio::test]
    async fn files_fail_when_their_bytes_are_gone_or_the_store_is_unknown() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let state = app(&test_db, in_dir(dir.path())).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let ada = caller(&state, ADA, &RW).await;
        let pg = blobs::save(&mut conn, &state, &ada, "text/plain", b"hello")
            .await
            .unwrap();
        settings::set(&mut *conn, BLOB_STORE, &"fs").await.unwrap();
        let png = b"\x89PNG";
        let fs_file = blobs::save(&mut conn, &state, &ada, "image/png", png)
            .await
            .unwrap();
        let on_disk = dir
            .path()
            .join("docs-blobs")
            .join(format!("{:02x}", fs_file.sha256[0]))
            .join(hex::encode(fs_file.sha256));
        std_fs::write(&on_disk, b"tampered").unwrap();
        let store = BlobStore::of(&state, StoreKind::Fs);
        assert_eq!(store.put(&mut conn, png).await.unwrap(), fs_file.sha256);
        assert_eq!(
            std_fs::read(&on_disk).unwrap(),
            b"tampered",
            "existing content is never rewritten"
        );
        sqlx::query("DELETE FROM omz.docs_blobs")
            .execute(&mut *conn)
            .await
            .unwrap();
        std_fs::remove_file(&on_disk).unwrap();
        let lost = [
            code(blobs::load(&mut conn, &state, pg.id).await),
            code(blobs::load(&mut conn, &state, fs_file.id).await),
        ];
        assert_eq!(lost, ["docs_blob_missing"; 2]);
        settings::set(&mut *conn, BLOB_STORE, &"s3").await.unwrap();
        let unknown = [
            code(config::blob_store(&mut *conn).await),
            code(blobs::save(&mut conn, &state, &ada, "text/plain", b"x").await),
        ];
        assert_eq!(unknown, ["docs_blob_store_unknown"; 2]);
        drop(conn);
        test_db.close().await;
    }

    #[tokio::test]
    async fn an_fs_store_that_cannot_write_or_read_fails_loudly() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = app(&test_db, in_dir(file.path())).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let blocked = BlobStore::of(&state, StoreKind::Fs);
        assert_eq!(
            code(blocked.put(&mut conn, b"x").await),
            "docs_blob_store_failed"
        );
        let dir = tempfile::tempdir().unwrap();
        let store = BlobStore::Fs(dir.path().to_owned());
        let sum = blobs::sha256(b"x");
        let path = dir
            .path()
            .join(format!("{:02x}", sum[0]))
            .join(hex::encode(sum));
        std_fs::create_dir_all(&path).unwrap();
        assert_eq!(
            code(store.get(&mut conn, &sum).await),
            "docs_blob_store_failed"
        );
        assert_eq!(
            store.get(&mut conn, &blobs::sha256(b"y")).await.unwrap(),
            None
        );
        assert_eq!(BlobStore::Pg.get(&mut conn, &sum).await.unwrap(), None);
        drop(conn);
        test_db.close().await;
    }

    fn query(q: &str, kinds: Option<&str>) -> PrincipalQuery {
        PrincipalQuery {
            q: Some(q.to_owned()),
            kinds: kinds.map(str::to_owned),
            ..PrincipalQuery::default()
        }
    }

    #[tokio::test]
    async fn the_picker_lists_everyone_people_units_and_roles_in_order() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        new_acl(&mut conn, &[("role:ops".to_owned(), Level::View)]).await;
        let ada = caller(&state, ADA, &["docs:read", "Night-Shift", "ops"]).await;
        let found = async |query: PrincipalQuery| {
            let page = principals::list(&state, &ada, &query).await.unwrap();
            page.items
                .into_iter()
                .map(|p| p.principal)
                .collect::<Vec<_>>()
        };
        let everyone = "everyone".to_owned();
        let cases = [
            (PrincipalQuery::default(), everything()),
            (
                query("on", None),
                vec![group(ONCALL), everyone.clone(), department(OPS)],
            ),
            (query("ADA@", None), vec![person_key(ADA)]),
            (query("plat", None), vec![team(PLATFORM)]),
            (
                query("", Some("team,group")),
                vec![everyone.clone(), team(PLATFORM), group(ONCALL)],
            ),
            (
                query("", Some("role")),
                vec![
                    everyone,
                    "role:docs:read".to_owned(),
                    "role:night-shift".to_owned(),
                    "role:ops".to_owned(),
                ],
            ),
            (
                query("ni", Some("role")),
                vec!["role:night-shift".to_owned()],
            ),
            (query("call", Some("group")), vec![group(ONCALL)]),
        ];
        for (query, want) in cases {
            let label = format!("{:?} {:?}", query.q, query.kinds);
            assert_eq!(found(query).await, want, "{label}");
        }
        drop(conn);
        test_db.close().await;
    }

    /// Every principal the default picker lists, in its order: everyone, people, departments with people, teams,
    /// groups, empty departments.
    fn everything() -> Vec<String> {
        vec![
            "everyone".to_owned(),
            person_key(ADA),
            person_key(BOB),
            person_key(CAROL),
            person_key(LOST),
            person_key(ROOT),
            department(ENG),
            team(PLATFORM),
            group(ONCALL),
            department(OPS),
        ]
    }

    #[tokio::test]
    async fn the_picker_pages_through_everything_and_refuses_unknown_kinds() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let ada = caller(&state, ADA, &RW).await;
        let mut paged = Vec::new();
        let mut reads = 0;
        let mut next = PrincipalQuery {
            limit: Some(3),
            ..PrincipalQuery::default()
        };
        loop {
            let page = principals::list(&state, &ada, &next).await.unwrap();
            reads += 1;
            paged.extend(page.items.into_iter().map(|p| p.principal));
            let Some(cursor) = page.next_cursor else {
                break;
            };
            next.cursor = Some(cursor);
        }
        assert_eq!((paged, reads), (everything(), 4));
        let unknown = principals::list(&state, &ada, &query("", Some("agent"))).await;
        assert_eq!(code(unknown), "docs_unknown_kind");
        test_db.close().await;
    }

    #[tokio::test]
    async fn people_resolve_by_address_or_id_while_active() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let state = app(&test_db, Config::default()).await;
        let mut conn = state.db().unwrap().pool().acquire().await.unwrap();
        let emails = keys(&[
            " ADA@example.org ",
            "gone@example.org",
            "nobody@example.org",
        ]);
        let found = principals::resolve(&mut conn, &emails, &[BOB, GONE, NOBODY])
            .await
            .unwrap();
        assert_eq!(
            found,
            [
                (ADA, "ada@example.org".to_owned()),
                (BOB, "bob@example.org".to_owned())
            ]
        );
        assert_eq!(principals::resolve(&mut conn, &[], &[]).await.unwrap(), []);
        assert_eq!(
            principals::visible_ids(&mut conn, &[GONE, CAROL, NOBODY])
                .await
                .unwrap(),
            [CAROL]
        );
        drop(conn);
        test_db.close().await;
    }

    async fn get_principals(
        router: &Router,
        actor: Option<Actor>,
        origin: Origin,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .uri("/api/v1/docs/principals?q=call&kinds=group")
            .body(Body::empty())
            .unwrap();
        if let Some(actor) = actor {
            request.extensions_mut().insert(actor);
        }
        if origin == Origin::Agent {
            request.extensions_mut().insert(AgentCall);
        }
        let response = router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn the_picker_route_needs_an_active_reader() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let kc = FakeKeycloak::start().await;
        let state = app(&test_db, keycloak(&kc.url)).await;
        let router = principals::routes(state);
        let listed = json!({"items": [{
            "principal": group(ONCALL), "kind": "group", "id": ONCALL, "label": "On call",
            "sublabel": null, "avatar_url": null, "member_count": null,
        }], "next_cursor": null});
        let refused = |error: Error| serde_json::to_value(error.body()).unwrap();
        let unread = Error::Forbidden {
            permission: "docs:read".to_owned(),
        };
        let cases = [
            (
                Some(user(ADA, &RW)),
                Origin::Direct,
                StatusCode::OK,
                listed.clone(),
            ),
            (Some(user(ADA, &RW)), Origin::Agent, StatusCode::OK, listed),
            (
                Some(user(CAROL, &[])),
                Origin::Direct,
                StatusCode::FORBIDDEN,
                refused(unread),
            ),
            (
                Some(user(GONE, &RW)),
                Origin::Direct,
                StatusCode::FORBIDDEN,
                refused(verified_required()),
            ),
            (
                None,
                Origin::Direct,
                StatusCode::FORBIDDEN,
                refused(verified_required()),
            ),
        ];
        for (actor, origin, status, want) in cases {
            let label = format!("{actor:?} {origin:?}");
            assert_eq!(
                get_principals(&router, actor, origin).await,
                (status, want),
                "{label}"
            );
        }
        test_db.close().await;
    }
}
