#[cfg(test)]
#[expect(clippy::too_many_lines, reason = "each test walks one flow end to end")]
mod tests {
    use std::env;
    use std::str::FromStr;
    use std::time::{Duration, Instant};

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode, header};
    use omz_core::actor::{Membership, MembershipFuture};
    use omz_core::auth::setup_authenticator;
    use omz_core::{Actor, AppState, Config, Db, ModuleSpec};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::caller::Level;
    use crate::db::{self, grants};
    use crate::moves::lock;
    use crate::recent;

    const ADA: Uuid = Uuid::from_u128(0xa1);
    const BOB: Uuid = Uuid::from_u128(0xb2);
    const CAROL: Uuid = Uuid::from_u128(0xc3);
    const ROOT: Uuid = Uuid::from_u128(0xd4);
    const ENG: Uuid = Uuid::from_u128(0x100);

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
            let name = format!("omz_docs_core_{}", Uuid::now_v7().simple());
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

    fn membership(_: &AppState, _: Uuid) -> MembershipFuture<'_> {
        Box::pin(async move {
            Ok(Membership {
                email: String::new(),
                groups: Vec::new(),
            })
        })
    }

    struct App {
        db: TestDb,
        router: Router,
        pool: PgPool,
        state: AppState,
    }

    async fn app() -> Option<App> {
        let db = TestDb::create().await?;
        let state = AppState::new(Config::default(), modules(), setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&db.url).await.unwrap())
            .await
            .unwrap();
        state.set_membership(membership).unwrap();
        let pool = state.db().unwrap().pool().clone();
        sqlx::query("INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering')")
            .bind(ENG)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name, department_id, active) \
             SELECT id, lower(name) || '@example.org', name, dept, true \
             FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS t(id, name, dept)",
        )
        .bind(vec![ADA, BOB, CAROL, ROOT])
        .bind(vec!["Ada", "Bob", "Carol", "Root"])
        .bind(vec![Some(ENG), Some(ENG), None, None])
        .execute(&pool)
        .await
        .unwrap();
        let router = (crate::spec().routes)(state.clone());
        Some(App {
            db,
            router,
            pool,
            state,
        })
    }

    fn actor(id: Uuid) -> Actor {
        let mut roles = vec!["docs:read".to_owned(), "docs:write".to_owned()];
        if id == ROOT {
            roles.push("admin".to_owned());
        }
        Actor::User {
            id,
            email: String::new(),
            roles,
        }
    }

    impl App {
        async fn raw(
            &self,
            who: Uuid,
            method: Method,
            uri: &str,
            body: Option<Value>,
        ) -> (StatusCode, Value, String) {
            let mut request = Request::builder().method(method).uri(uri);
            if body.is_some() {
                request = request.header(header::CONTENT_TYPE, "application/json");
            }
            let payload = body.map_or_else(Body::empty, |b| Body::from(b.to_string()));
            let mut request = request.body(payload).unwrap();
            request.extensions_mut().insert(actor(who));
            let response = self.router.clone().oneshot(request).await.unwrap();
            let status = response.status();
            let etag = response
                .headers()
                .get(header::ETAG)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            (status, value, etag)
        }

        async fn call(
            &self,
            who: Uuid,
            method: Method,
            uri: &str,
            body: Option<Value>,
        ) -> (StatusCode, Value) {
            let (status, value, _) = self.raw(who, method, uri, body).await;
            (status, value)
        }

        async fn ok(&self, who: Uuid, method: Method, uri: &str, body: Option<Value>) -> Value {
            let (status, value) = self.call(who, method.clone(), uri, body).await;
            assert!(status.is_success(), "{method} {uri}: {status} {value}");
            value
        }

        async fn space(&self, who: Uuid, key: &str, grants: Option<Value>) -> Value {
            let mut body = json!({"key": key, "name": format!("Space {key}")});
            if let Some(g) = grants {
                body["grants"] = g;
            }
            self.ok(who, Method::POST, "/api/v1/docs/spaces", Some(body))
                .await
        }

        async fn page(&self, who: Uuid, key: &str, title: &str, parent: Option<&Value>) -> Uuid {
            let body = json!({"space_key": key, "title": title, "parent_id": parent,
                "format": "markdown", "content": format!("# {title}\n\nbody of {title}")});
            id(&self
                .ok(who, Method::POST, "/api/v1/docs/pages", Some(body))
                .await)
        }
    }

    fn id(v: &Value) -> Uuid {
        v["id"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .unwrap()
    }

    fn code(v: &Value) -> &str {
        v["error"]["code"].as_str().unwrap_or_default()
    }

    fn keys_of(list: &Value) -> Vec<String> {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["key"].as_str().map(str::to_owned))
            .collect()
    }

    fn titles(list: &Value) -> Vec<String> {
        let mut out: Vec<String> = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["title"].as_str().map(str::to_owned))
            .collect();
        out.sort();
        out
    }

    #[tokio::test]
    async fn the_first_me_makes_one_personal_space_that_admins_never_see() {
        let Some(app) = app().await else {
            return;
        };
        let me = app.ok(ADA, Method::GET, "/api/v1/docs/me", None).await;
        let personal = me["personal_space"]["key"].as_str().unwrap().to_owned();
        assert_eq!(personal, "~ada");
        assert_eq!(me["person"]["id"], json!(ADA));
        assert_eq!(me["counts"]["starred"], json!(0));
        assert_eq!(me["default_space_key"], json!("~ada"));
        assert_eq!(me["super_admin"], json!(false));
        assert_eq!(me["limits"]["max_copy_pages"], json!(500));
        assert_eq!(me["schema_version"], json!(omz_docmodel::schema_version()));
        let principals = me["principals"].as_array().unwrap();
        assert!(principals.contains(&json!(format!("person:{ADA}"))));
        assert!(principals.contains(&json!(format!("department:{ENG}"))));
        let root = app.ok(ROOT, Method::GET, "/api/v1/docs/me", None).await;
        assert_eq!(root["super_admin"], json!(true));
        assert_eq!(root["personal_space"]["key"], json!("~root"));
        let again = app.ok(ADA, Method::GET, "/api/v1/docs/me", None).await;
        assert_eq!(again["personal_space"], me["personal_space"]);
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.docs_spaces WHERE kind = 'personal' AND owner_id = $1",
        )
        .bind(ADA)
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!(count, 1);
        let mine = app.ok(ADA, Method::GET, "/api/v1/docs/spaces", None).await;
        assert!(keys_of(&mine).contains(&personal));
        for who in [ROOT, BOB] {
            let listed = app.ok(who, Method::GET, "/api/v1/docs/spaces", None).await;
            assert!(!keys_of(&listed).contains(&personal), "{who}");
            let (status, _) = app
                .call(who, Method::GET, "/api/v1/docs/spaces/~ada", None)
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{who}");
        }
        let (status, body) = app
            .call(
                ADA,
                Method::DELETE,
                "/api/v1/docs/spaces/~ada?confirm=~ada",
                None,
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_personal_space_kept")
        );
        let home = app.page(ADA, "~ada", "Notes", None).await;
        let (status, _) = app
            .call(
                ROOT,
                Method::GET,
                &format!("/api/v1/docs/pages/{home}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.db.close().await;
    }

    #[tokio::test]
    async fn spaces_are_made_changed_deleted_and_restored() {
        let Some(app) = app().await else {
            return;
        };
        let made = app.space(ADA, "ENG", None).await;
        assert_eq!(made["kind"], json!("team"));
        assert!(made["home_page_id"].is_string());
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                "/api/v1/docs/spaces",
                Some(json!({"key": "ENG", "name": "Again"})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_space_key_taken")
        );
        assert_eq!(
            body["error"]["fields"],
            json!({"key": "Another space uses this key"})
        );
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                "/api/v1/docs/spaces",
                Some(json!({"key": "no way", "name": "Bad"})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_space_key_invalid")
        );
        assert!(body["error"]["fields"]["key"].is_string());
        let (status, _, etag) = app
            .raw(BOB, Method::GET, "/api/v1/docs/spaces/ENG", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_ne!(etag, "");
        let mut request = Request::get("/api/v1/docs/spaces/ENG")
            .header(header::IF_NONE_MATCH, etag)
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(actor(BOB));
        let cached = app.router.clone().oneshot(request).await.unwrap();
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        let rename = Some(json!({"name": "Engineering"}));
        let (status, _) = app
            .call(
                BOB,
                Method::PATCH,
                "/api/v1/docs/spaces/ENG",
                rename.clone(),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let renamed = app
            .ok(ADA, Method::PATCH, "/api/v1/docs/spaces/ENG", rename)
            .await;
        assert_eq!(renamed["name"], json!("Engineering"));
        let (status, _) = app
            .call(
                CAROL,
                Method::PATCH,
                "/api/v1/docs/spaces/ENG",
                Some(json!({"home_page_id": Uuid::now_v7()})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = app
            .call(
                ADA,
                Method::PATCH,
                "/api/v1/docs/spaces/ENG",
                Some(json!({"home_page_id": Uuid::now_v7()})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::UNPROCESSABLE_ENTITY, "docs_home_page_invalid")
        );
        let (status, body) = app
            .call(ADA, Method::DELETE, "/api/v1/docs/spaces/ENG", None)
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_confirm_required")
        );
        app.ok(
            ADA,
            Method::DELETE,
            "/api/v1/docs/spaces/ENG?confirm=ENG",
            None,
        )
        .await;
        let (status, _) = app
            .call(ADA, Method::GET, "/api/v1/docs/spaces/ENG", None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = app
            .call(ADA, Method::POST, "/api/v1/docs/spaces/ENG/restore", None)
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        app.ok(ROOT, Method::POST, "/api/v1/docs/spaces/ENG/restore", None)
            .await;
        let listed = app
            .ok(CAROL, Method::GET, "/api/v1/docs/spaces", None)
            .await;
        assert!(keys_of(&listed).contains(&"ENG".to_owned()));
        app.db.close().await;
    }

    #[tokio::test]
    async fn pages_are_written_read_listed_and_moved() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let parent = json!(a);
        let b = app.page(ADA, "ENG", "Beta", Some(&parent)).await;
        let c = app.page(BOB, "ENG", "Gamma", Some(&json!(b))).await;
        let (status, _) = app
            .call(
                CAROL,
                Method::POST,
                "/api/v1/docs/pages",
                Some(json!({"space_key": "ENG", "title": "Nope"})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let md = app
            .ok(
                CAROL,
                Method::GET,
                &format!("/api/v1/docs/pages/{a}?format=markdown"),
                None,
            )
            .await;
        assert!(
            md["content"].as_str().unwrap().contains("body of Alpha"),
            "{md}"
        );
        assert_eq!(md["space"]["key"], json!("ENG"));
        let json_page = app
            .ok(ADA, Method::GET, &format!("/api/v1/docs/pages/{c}"), None)
            .await;
        assert_eq!(json_page["content"]["type"], json!("doc"));
        assert_eq!(json_page["ancestors"].as_array().map(Vec::len), Some(2));
        let patched = app
            .ok(
                ADA,
                Method::PATCH,
                &format!("/api/v1/docs/pages/{a}"),
                Some(json!({"title": "Alpha 2"})),
            )
            .await;
        assert_eq!(patched["title"], json!("Alpha 2"));
        let (status, _) = app
            .call(
                CAROL,
                Method::PATCH,
                &format!("/api/v1/docs/pages/{a}"),
                Some(json!({"title": "x"})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = app
            .call(
                ADA,
                Method::PUT,
                &format!("/api/v1/docs/pages/{a}"),
                Some(json!({})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::METHOD_NOT_ALLOWED, "docs_method_moved")
        );
        let tree = app
            .ok(CAROL, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(tree["next_cursor"], Value::Null);
        assert_eq!(tree["truncated"], json!(false));
        assert_eq!(titles(&tree), ["Alpha 2", "Beta", "Gamma", "Overview"]);
        let kids = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{a}/children"),
                None,
            )
            .await;
        assert_eq!(titles(&kids), ["Beta"]);
        let up = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{c}/ancestors"),
                None,
            )
            .await;
        assert_eq!(titles(&up), ["Alpha 2", "Beta"]);
        let down = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{a}/descendants?depth=2"),
                None,
            )
            .await;
        assert_eq!(down.to_string().matches("Gamma").count(), 1, "{down}");
        let moved = app
            .ok(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{b}/move"),
                Some(json!({"parent_id": null})),
            )
            .await;
        assert_eq!(moved["parent_id"], Value::Null);
        assert_eq!(moved["access_pinned"], json!(false));
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{b}/move"),
                Some(json!({"parent_id": c})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_move_cycle")
        );
        let after = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_ne!(after["tree_rev"], tree["tree_rev"]);
        app.db.close().await;
    }

    #[tokio::test]
    async fn copies_take_their_subtree_and_refuse_to_widen_without_admin() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(
            ADA,
            "SEC",
            Some(
                json!([{"principal": format!("person:{ADA}"), "level": "admin"},
            {"principal": format!("person:{BOB}"), "level": "edit"}]),
            ),
        )
        .await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        app.page(ADA, "ENG", "Beta", Some(&json!(a))).await;
        let copied = app
            .ok(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{a}/copy"),
                Some(json!({"include_children": true})),
            )
            .await;
        assert_eq!(copied["title"], json!("Copy of Alpha"));
        assert_eq!(copied["child_count"], json!(1));
        let secret = app.page(ADA, "SEC", "Secret", None).await;
        let uri = format!("/api/v1/docs/pages/{secret}/copy");
        let (status, body) = app
            .call(BOB, Method::POST, &uri, Some(json!({"space_key": "ENG"})))
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_copy_widens")
        );
        let (status, body) = app
            .call(
                BOB,
                Method::POST,
                &uri,
                Some(json!({"space_key": "ENG", "dry_run": true})),
            )
            .await;
        assert_eq!((status, body), (StatusCode::OK, json!({"widens": true})));
        let (status, _) = app
            .call(
                BOB,
                Method::POST,
                &uri,
                Some(json!({"space_key": "ENG", "widen": true})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                &uri,
                Some(json!({"space_key": "ENG", "widen": true, "title": "Declassified"})),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["space_key"], json!("ENG"));
        let narrow = app
            .ok(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/pages/{a}/copy"),
                Some(json!({"space_key": "SEC", "parent_id": null})),
            )
            .await;
        assert_eq!(narrow["space_key"], json!("SEC"));
        app.db.close().await;
    }

    #[tokio::test]
    async fn trash_restores_and_purges_and_purged_ids_stay_retired() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let page = format!("/api/v1/docs/pages/{a}");
        app.ok(BOB, Method::DELETE, &page, None).await;
        let (status, _) = app.call(ADA, Method::GET, &page, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, body) = app.call(ADA, Method::GET, "/api/v1/docs/trash", None).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_space_required")
        );
        let trash = app
            .ok(ADA, Method::GET, "/api/v1/docs/trash?space=ENG", None)
            .await;
        assert_eq!(titles(&trash), ["Alpha"]);
        let (status, body) = app
            .call(
                ADA,
                Method::DELETE,
                &format!("/api/v1/docs/pages/{}/forever", Uuid::now_v7()),
                None,
            )
            .await;
        assert!(status.is_client_error(), "{status} {body}");
        app.ok(ADA, Method::POST, &format!("{page}/restore"), None)
            .await;
        app.ok(ADA, Method::GET, &page, None).await;
        let (status, body) = app
            .call(ADA, Method::DELETE, &format!("{page}/forever"), None)
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_not_trashed")
        );
        app.ok(ADA, Method::DELETE, &page, None).await;
        let (status, _) = app
            .call(BOB, Method::DELETE, &format!("{page}/forever"), None)
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = app
            .call(ADA, Method::DELETE, &format!("{page}/forever"), None)
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                "/api/v1/docs/pages",
                Some(json!({"id": a, "space_key": "ENG", "title": "Again"})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_id_retired")
        );
        let (status, _) = app
            .call(ADA, Method::POST, &format!("{page}/restore"), None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.db.close().await;
    }

    #[tokio::test]
    async fn templates_are_written_by_admins_and_make_pages() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let made = app
            .ok(
                ADA,
                Method::POST,
                "/api/v1/docs/templates",
                Some(json!({"space_key": "ENG", "name": "Runbook", "markdown": "# Steps"})),
            )
            .await;
        let t = id(&made);
        assert_eq!(made["space"]["key"], json!("ENG"));
        let (status, _) = app
            .call(
                BOB,
                Method::POST,
                "/api/v1/docs/templates",
                Some(json!({"name": "Global", "markdown": "x"})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        app.ok(
            ROOT,
            Method::POST,
            "/api/v1/docs/templates",
            Some(json!({"name": "Global", "markdown": "x"})),
        )
        .await;
        let globals = app
            .ok(CAROL, Method::GET, "/api/v1/docs/templates", None)
            .await;
        assert_eq!(titles_named(&globals), ["Global"]);
        let both = app
            .ok(CAROL, Method::GET, "/api/v1/docs/templates?space=ENG", None)
            .await;
        assert_eq!(titles_named(&both), ["Global", "Runbook"]);
        let read = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/templates/{t}"),
                None,
            )
            .await;
        assert_eq!(read["content"]["type"], json!("doc"));
        let used = app
            .ok(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/templates/{t}/use"),
                Some(json!({"space_key": "ENG"})),
            )
            .await;
        assert_eq!(used["title"], json!("Runbook"));
        let page = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{}?format=markdown", id(&used)),
                None,
            )
            .await;
        assert!(page["content"].as_str().unwrap().contains("Steps"));
        let (status, _) = app
            .call(
                BOB,
                Method::PATCH,
                &format!("/api/v1/docs/templates/{t}"),
                Some(json!({"name": "Mine"})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let renamed = app
            .ok(
                ADA,
                Method::PATCH,
                &format!("/api/v1/docs/templates/{t}"),
                Some(json!({"name": "Runbook 2", "icon": ""})),
            )
            .await;
        assert_eq!(renamed["name"], json!("Runbook 2"));
        let (status, _) = app
            .call(
                ADA,
                Method::DELETE,
                &format!("/api/v1/docs/templates/{t}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = app
            .call(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/templates/{t}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.db.close().await;
    }

    fn titles_named(list: &Value) -> Vec<String> {
        let mut out: Vec<String> = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["name"].as_str().map(str::to_owned))
            .collect();
        out.sort();
        out
    }

    #[tokio::test]
    async fn deleting_a_person_keeps_what_they_wrote_with_no_author() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let page = app.page(BOB, "ENG", "Written by Bob", None).await;
        let star = format!("/api/v1/docs/pages/{page}/star");
        app.ok(BOB, Method::PUT, &star, None).await;
        let comment = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO omz.docs_comments (id, page_id, thread_id, kind, body_json, author_id) \
             VALUES ($1, $2, $1, 'page', '{}'::jsonb, $3)",
        )
        .bind(comment)
        .bind(page)
        .bind(BOB)
        .execute(&app.pool)
        .await
        .unwrap();
        sqlx::query("DELETE FROM omz.people WHERE id = $1")
            .bind(BOB)
            .execute(&app.pool)
            .await
            .unwrap();
        let author: Option<Uuid> =
            sqlx::query_scalar("SELECT author_id FROM omz.docs_comments WHERE id = $1")
                .bind(comment)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        assert_eq!(author, None);
        let creator: Option<Uuid> =
            sqlx::query_scalar("SELECT created_by FROM omz.docs_pages WHERE id = $1")
                .bind(page)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        assert_eq!(creator, None);
        let stars: i64 =
            sqlx::query_scalar("SELECT count(*) FROM omz.docs_stars WHERE person_id = $1")
                .bind(BOB)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        assert_eq!(stars, 0);
        let read = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{page}"),
                None,
            )
            .await;
        assert_eq!(read["title"], "Written by Bob");
        app.db.close().await;
    }

    #[tokio::test]
    async fn stars_and_visits_are_per_person() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let star = format!("/api/v1/docs/pages/{a}/star");
        app.ok(BOB, Method::PUT, &star, None).await;
        app.ok(BOB, Method::PUT, &star, None).await;
        app.ok(BOB, Method::PUT, "/api/v1/docs/spaces/ENG/star", None)
            .await;
        let starred = app.ok(BOB, Method::GET, "/api/v1/docs/starred", None).await;
        assert_eq!(
            starred["items"].as_array().map(Vec::len),
            Some(2),
            "{starred}"
        );
        let me = app.ok(BOB, Method::GET, "/api/v1/docs/me", None).await;
        assert_eq!(me["counts"]["starred"], json!(2));
        let none = app
            .ok(CAROL, Method::GET, "/api/v1/docs/starred", None)
            .await;
        assert_eq!(none["items"], json!([]));
        app.ok(BOB, Method::DELETE, &star, None).await;
        app.ok(BOB, Method::DELETE, "/api/v1/docs/spaces/ENG/star", None)
            .await;
        let empty = app.ok(BOB, Method::GET, "/api/v1/docs/starred", None).await;
        assert_eq!(empty["items"], json!([]));
        app.ok(CAROL, Method::GET, &format!("/api/v1/docs/pages/{a}"), None)
            .await;
        let recent = app
            .ok(CAROL, Method::GET, "/api/v1/docs/recent", None)
            .await;
        assert_eq!(titles(&recent), ["Alpha"]);
        let edited = app
            .ok(CAROL, Method::GET, "/api/v1/docs/recent?edited=true", None)
            .await;
        assert_eq!(edited["items"], json!([]));
        let theirs = app.ok(BOB, Method::GET, "/api/v1/docs/recent", None).await;
        assert_eq!(theirs["items"], json!([]));
        app.ok(
            BOB,
            Method::GET,
            &format!("/api/v1/docs/pages/{a}?visit=false"),
            None,
        )
        .await;
        let quiet = app.ok(BOB, Method::GET, "/api/v1/docs/recent", None).await;
        assert_eq!(quiet["items"], json!([]));
        app.db.close().await;
    }

    impl App {
        async fn space_acl(&self, key: &str) -> Uuid {
            sqlx::query_scalar("SELECT acl_id FROM omz.docs_spaces WHERE key = $1")
                .bind(key)
                .fetch_one(&self.pool)
                .await
                .unwrap()
        }

        async fn restrict(&self, page: Uuid, grants: &[(String, Level)]) {
            let mut conn = self.pool.acquire().await.unwrap();
            let acl = grants::new_acl(&mut conn, grants, None).await.unwrap();
            drop(conn);
            self.own_acl(page, acl).await;
        }

        async fn own_acl(&self, page: Uuid, acl: Uuid) {
            sqlx::query("UPDATE omz.docs_pages SET acl_id = $2, own_acl = true WHERE id = $1")
                .bind(page)
                .bind(acl)
                .execute(&self.pool)
                .await
                .unwrap();
        }

        async fn bulk_children(&self, key: &str, parent: Uuid, n: i32) {
            let acl = self.space_acl(key).await;
            sqlx::query(
                "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) \
                 SELECT s.id, $2, 'b' || lpad(g::text, 4, '0'), 'P' || g, $3 \
                 FROM omz.docs_spaces s, generate_series(1, $4) g WHERE s.key = $1",
            )
            .bind(key)
            .bind(parent)
            .bind(acl)
            .bind(n)
            .execute(&self.pool)
            .await
            .unwrap();
        }
    }

    fn person(id: Uuid) -> String {
        format!("person:{id}")
    }

    fn top_titles(tree: &Value) -> Vec<String> {
        tree["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p["parent_id"].is_null())
            .filter_map(|p| p["title"].as_str().map(str::to_owned))
            .collect()
    }

    #[tokio::test]
    async fn a_copy_lands_beside_its_source_and_keeps_to_the_title_and_size_limits() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        app.page(ADA, "ENG", "Beta", None).await;
        let uri = format!("/api/v1/docs/pages/{a}/copy");
        app.ok(ADA, Method::POST, &uri, Some(json!({}))).await;
        let tree = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(
            top_titles(&tree),
            ["Overview", "Alpha", "Copy of Alpha", "Beta"]
        );
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                &uri,
                Some(json!({"title": "t".repeat(501)})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_text_too_long")
        );
        let long = app
            .ok(
                ADA,
                Method::POST,
                &uri,
                Some(json!({"title": "t".repeat(500)})),
            )
            .await;
        assert_eq!(long["title"].as_str().map(str::len), Some(500));
        app.bulk_children("ENG", a, 500).await;
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                &uri,
                Some(json!({"include_children": true})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::PAYLOAD_TOO_LARGE, "docs_too_large")
        );
        let b = app.page(ADA, "ENG", "Gamma", None).await;
        app.bulk_children("ENG", b, 499).await;
        let copied = app
            .ok(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{b}/copy"),
                Some(json!({"include_children": true})),
            )
            .await;
        assert_eq!(copied["child_count"], json!(499));
        app.db.close().await;
    }

    #[tokio::test]
    async fn a_copy_under_a_hidden_parent_goes_to_the_top() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let p = app.page(ADA, "ENG", "Private", None).await;
        let c = app.page(ADA, "ENG", "Open", Some(&json!(p))).await;
        let open = app.space_acl("ENG").await;
        app.restrict(p, &[(person(ADA), Level::Admin)]).await;
        app.own_acl(c, open).await;
        let copied = app
            .ok(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/pages/{c}/copy"),
                Some(json!({})),
            )
            .await;
        assert_eq!(copied["parent_id"], Value::Null);
        let tree = app
            .ok(BOB, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(
            top_titles(&tree).last().map(String::as_str),
            Some("Copy of Open")
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn widening_a_copy_needs_admin_on_every_page_that_widens() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(
            ADA,
            "SEC",
            Some(json!([{"principal": person(ADA), "level": "admin"},
            {"principal": person(BOB), "level": "edit"}])),
        )
        .await;
        let mine = app.page(ADA, "SEC", "Mine", None).await;
        app.restrict(mine, &[(person(BOB), Level::Admin)]).await;
        let widen = Some(json!({"space_key": "ENG", "widen": true}));
        let (status, body) = app
            .call(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/pages/{mine}/copy"),
                widen.clone(),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let root = app.page(ADA, "SEC", "Root", None).await;
        app.restrict(
            root,
            &[
                ("everyone".to_owned(), Level::View),
                (person(BOB), Level::Edit),
            ],
        )
        .await;
        let child = app.page(ADA, "SEC", "Child", Some(&json!(root))).await;
        app.restrict(child, &[(person(BOB), Level::Admin)]).await;
        let body = Some(json!({"space_key": "ENG", "widen": true, "include_children": true}));
        let (status, _) = app
            .call(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/pages/{root}/copy"),
                body,
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let plain = app.page(ADA, "SEC", "Plain", None).await;
        let (status, _) = app
            .call(
                BOB,
                Method::POST,
                &format!("/api/v1/docs/pages/{plain}/copy"),
                widen,
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        app.db.close().await;
    }

    #[tokio::test]
    async fn space_admins_count_as_readers_on_both_sides_of_a_copy() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(
            ADA,
            "SEC",
            Some(json!([{"principal": person(ADA), "level": "admin"}])),
        )
        .await;
        let source = app.page(ADA, "SEC", "Source", None).await;
        app.restrict(source, &[(person(BOB), Level::Admin)]).await;
        let target = app.page(ADA, "ENG", "Target", None).await;
        app.restrict(
            target,
            &[(person(ADA), Level::View), (person(BOB), Level::Edit)],
        )
        .await;
        let uri = format!("/api/v1/docs/pages/{source}/copy");
        let dry = Some(json!({"space_key": "ENG", "parent_id": target, "dry_run": true}));
        let (status, body) = app.call(BOB, Method::POST, &uri, dry).await;
        assert_eq!((status, body), (StatusCode::OK, json!({"widens": false})));
        let made = app
            .ok(
                BOB,
                Method::POST,
                &uri,
                Some(json!({"space_key": "ENG", "parent_id": target})),
            )
            .await;
        assert_eq!(made["parent_id"], json!(target));
        app.db.close().await;
    }

    #[tokio::test]
    async fn copies_bring_attachments_and_labels_unless_asked_not_to() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        sqlx::query(
            "WITH f AS (INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store) \
               VALUES (sha256('x'), 1, 'text/plain', 'pg') RETURNING id), \
             l AS (INSERT INTO omz.docs_labels (name) VALUES ('ops') RETURNING id), \
             pa AS (INSERT INTO omz.docs_page_attachments (page_id, blob_id, filename, size_bytes) \
               SELECT $1, id, 'x.txt', 1 FROM f) \
             INSERT INTO omz.docs_page_labels (page_id, label_id) SELECT $1, id FROM l",
        )
        .bind(a)
        .execute(&app.pool)
        .await
        .unwrap();
        let uri = format!("/api/v1/docs/pages/{a}/copy");
        let full = id(&app.ok(ADA, Method::POST, &uri, Some(json!({}))).await);
        let bare = id(&app
            .ok(
                ADA,
                Method::POST,
                &uri,
                Some(json!({"include_attachments": false, "include_labels": false})),
            )
            .await);
        for (page, want) in [(full, 1_i64), (bare, 0)] {
            let counts: (i64, i64) = sqlx::query_as(
                "SELECT (SELECT count(*) FROM omz.docs_page_attachments WHERE page_id = $1), \
                        (SELECT count(*) FROM omz.docs_page_labels WHERE page_id = $1)",
            )
            .bind(page)
            .fetch_one(&app.pool)
            .await
            .unwrap();
            assert_eq!(counts, (want, want), "{page}");
        }
        let audits: Vec<Value> = sqlx::query_scalar(
            "SELECT data FROM omz.audit_log WHERE action = 'docs.page_copied' ORDER BY id",
        )
        .fetch_all(&app.pool)
        .await
        .unwrap();
        let counts: Vec<(Value, Value, Value)> = audits
            .iter()
            .map(|d| {
                (
                    d["pages"].clone(),
                    d["attachments"].clone(),
                    d["labels"].clone(),
                )
            })
            .collect();
        assert_eq!(
            counts,
            [
                (json!(1), json!(1), json!(1)),
                (json!(1), json!(0), json!(0))
            ]
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn tree_writes_wait_five_seconds_for_the_space_lock_then_answer_busy() {
        let Some(app) = app().await else {
            return;
        };
        let space = id(&app.space(ADA, "ENG", None).await);
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let mut tx = db::begin(&app.state).await.unwrap();
        lock::lock_spaces(&mut tx, &[space]).await.unwrap();
        let settings: (String, String) = sqlx::query_as(
            "SELECT current_setting('statement_timeout'), current_setting('lock_timeout')",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(settings, ("5s".to_owned(), "5s".to_owned()));
        let started = Instant::now();
        let (status, body) = app
            .call(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{a}/move"),
                Some(json!({"parent_id": null})),
            )
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::SERVICE_UNAVAILABLE, "docs_tree_busy")
        );
        assert!(
            started.elapsed() >= Duration::from_secs(4),
            "{:?}",
            started.elapsed()
        );
        tx.rollback().await.unwrap();
        app.ok(
            ADA,
            Method::POST,
            &format!("/api/v1/docs/pages/{a}/move"),
            Some(json!({"parent_id": null})),
        )
        .await;
        app.db.close().await;
    }

    #[tokio::test]
    async fn a_slot_with_no_room_renumbers_up_to_five_thousand_siblings() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let parent = app.page(ADA, "ENG", "Parent", None).await;
        let m = app.page(ADA, "ENG", "Mover", None).await;
        app.bulk_children("ENG", parent, 5_000).await;
        let pair: Vec<Uuid> = sqlx::query_scalar(
            "UPDATE omz.docs_pages SET position = 'b0001' WHERE parent_id = $1 AND title IN ('P1', 'P2') \
             RETURNING id",
        )
        .bind(parent)
        .fetch_all(&app.pool)
        .await
        .unwrap();
        let first: Uuid = sqlx::query_scalar(
            "SELECT id FROM omz.docs_pages WHERE parent_id = $1 AND title = 'P1'",
        )
        .bind(parent)
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!(pair.len(), 2);
        let uri = format!("/api/v1/docs/pages/{m}/move");
        let body = Some(json!({"parent_id": parent, "after_id": first}));
        let (status, out) = app.call(ADA, Method::POST, &uri, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{out}");
        let order: Vec<String> = sqlx::query_scalar(
            "SELECT title FROM omz.docs_pages WHERE parent_id = $1 ORDER BY position LIMIT 3",
        )
        .bind(parent)
        .fetch_all(&app.pool)
        .await
        .unwrap();
        assert_eq!(order.first().map(String::as_str), Some("P1"));
        assert_eq!(order.get(1).map(String::as_str), Some("Mover"));
        let distinct: i64 = sqlx::query_scalar(
            "SELECT count(DISTINCT position) FROM omz.docs_pages WHERE parent_id = $1",
        )
        .bind(parent)
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!(distinct, 5_001);
        let n = app.page(ADA, "ENG", "Next", None).await;
        sqlx::query("UPDATE omz.docs_pages SET position = 'b0001' WHERE parent_id = $1 AND title IN ('P1', 'P2')")
            .bind(parent)
            .execute(&app.pool)
            .await
            .unwrap();
        let (status, out) = app
            .call(
                ADA,
                Method::POST,
                &format!("/api/v1/docs/pages/{n}/move"),
                body,
            )
            .await;
        assert_eq!(
            (status, code(&out)),
            (StatusCode::CONFLICT, "docs_position_unavailable")
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn moves_place_pages_between_siblings_and_pin_access_that_would_widen() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(
            ADA,
            "SEC",
            Some(json!([{"principal": person(ADA), "level": "admin"}])),
        )
        .await;
        let a = app.page(ADA, "ENG", "A", None).await;
        let b = app.page(ADA, "ENG", "B", None).await;
        let c = app.page(ADA, "ENG", "C", None).await;
        let mv = |p: Uuid| format!("/api/v1/docs/pages/{p}/move");
        app.ok(ADA, Method::POST, &mv(c), Some(json!({"before_id": a})))
            .await;
        app.ok(ADA, Method::POST, &mv(a), Some(json!({"after_id": c})))
            .await;
        let tree = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(top_titles(&tree), ["Overview", "C", "A", "B"]);
        app.ok(ADA, Method::POST, &mv(b), Some(json!({"before_id": c})))
            .await;
        let tree = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(top_titles(&tree), ["Overview", "B", "C", "A"]);
        let other = app.page(ADA, "SEC", "Other", None).await;
        let (status, body) = app
            .call(ADA, Method::POST, &mv(a), Some(json!({"after_id": other})))
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_not_a_sibling")
        );
        let (status, body) = app
            .call(ADA, Method::POST, &mv(a), Some(json!({"parent_id": other})))
            .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "docs_parent_elsewhere")
        );
        let (status, _) = app
            .call(CAROL, Method::POST, &mv(a), Some(json!({"before_id": b})))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let secret = app.page(ADA, "SEC", "Secret", None).await;
        let pinned = app
            .ok(
                ADA,
                Method::POST,
                &mv(secret),
                Some(json!({"space_key": "ENG"})),
            )
            .await;
        assert_eq!(pinned["access_pinned"], json!(true));
        let (status, _) = app
            .call(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{secret}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let open = app.page(ADA, "SEC", "Open", None).await;
        app.page(ADA, "SEC", "Open child", Some(&json!(open))).await;
        let opened = app
            .ok(
                ADA,
                Method::POST,
                &mv(open),
                Some(json!({"space_key": "ENG", "inherit": true})),
            )
            .await;
        assert_eq!(opened["access_pinned"], json!(false));
        let eng = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert!(eng.to_string().contains("Open child"), "{eng}");
        let sec = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/SEC/tree", None)
            .await;
        assert!(!sec.to_string().contains("Open child"), "{sec}");
        app.space(BOB, "BOBS", None).await;
        let bobs = app.page(BOB, "BOBS", "Bob's", None).await;
        let to_eng = Some(json!({"space_key": "ENG", "inherit": true}));
        let (status, body) = app.call(BOB, Method::POST, &mv(bobs), to_eng).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_access_lockout")
        );
        let (status, _) = app
            .call(ADA, Method::POST, &mv(bobs), Some(json!({"inherit": true})))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let kept = app
            .ok(
                BOB,
                Method::POST,
                &mv(bobs),
                Some(json!({"space_key": "ENG"})),
            )
            .await;
        assert_eq!(kept["access_pinned"], json!(true));
        let (status, _) = app
            .call(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{open}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        app.db.close().await;
    }

    fn keys(list: &Value) -> Vec<String> {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["key"].as_str().map(str::to_owned))
            .collect()
    }

    #[tokio::test]
    async fn space_lists_filter_page_and_show_spaces_seen_through_one_page() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ALP", None).await;
        app.space(ADA, "BET", None).await;
        app.space(
            ADA,
            "SEC",
            Some(json!([{"principal": person(ADA), "level": "admin"}])),
        )
        .await;
        let shared = app.page(ADA, "SEC", "Shared", None).await;
        app.page(ADA, "SEC", "Hidden", None).await;
        app.restrict(
            shared,
            &[(person(ADA), Level::Admin), (person(BOB), Level::View)],
        )
        .await;
        app.ok(
            ADA,
            Method::PATCH,
            "/api/v1/docs/spaces/BET",
            Some(json!({"archived": true})),
        )
        .await;
        app.ok(ADA, Method::PUT, "/api/v1/docs/spaces/ALP/star", None)
            .await;
        let list = |who, q: &str| {
            let uri = format!("/api/v1/docs/spaces{q}");
            let app = &app;
            async move { app.ok(who, Method::GET, &uri, None).await }
        };
        assert_eq!(keys(&list(ADA, "").await), ["SEC", "ALP"]);
        assert_eq!(
            keys(&list(ADA, "?include_archived=true").await),
            ["SEC", "BET", "ALP"]
        );
        assert_eq!(keys(&list(ADA, "?q=space%20a").await), ["ALP"]);
        assert_eq!(keys(&list(ADA, "?q=se").await), ["SEC"]);
        assert_eq!(keys(&list(ADA, "?starred=true").await), ["ALP"]);
        assert_eq!(
            keys(&list(ADA, "?kind=team&include_archived=true").await),
            ["SEC", "BET", "ALP"]
        );
        let first = list(ADA, "?limit=1").await;
        assert_eq!(keys(&first), ["SEC"]);
        let cursor = first["next_cursor"].as_str().unwrap().to_owned();
        let second = list(ADA, &format!("?limit=1&cursor={cursor}")).await;
        assert_eq!(keys(&second), ["ALP"]);
        assert_eq!(second["next_cursor"], Value::Null);
        let bob = list(BOB, "").await;
        assert_eq!(keys(&bob), ["SEC", "ALP"]);
        let sec = bob["items"].get(0).unwrap();
        assert_eq!(
            (sec["partial"].clone(), sec["my_level"].clone()),
            (json!(true), Value::Null)
        );
        assert_eq!(sec["page_count"], json!(1));
        let alp = bob["items"].get(1).unwrap();
        assert_eq!(
            (alp["partial"].clone(), alp["my_level"].clone()),
            (json!(false), json!("edit"))
        );
        assert_eq!(alp["starred"], json!(false));
        let (status, _) = app
            .call(CAROL, Method::GET, "/api/v1/docs/spaces/SEC", None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.ok(ADA, Method::GET, "/api/v1/docs/me", None).await;
        assert_eq!(keys(&list(ADA, "?kind=personal").await), ["~ada"]);
        app.db.close().await;
    }

    #[tokio::test]
    async fn trash_groups_come_back_together_and_land_on_top_when_their_parent_is_gone() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let p = app.page(ADA, "ENG", "Parent", None).await;
        let c = app.page(ADA, "ENG", "Child", Some(&json!(p))).await;
        let g = app.page(ADA, "ENG", "Grandchild", Some(&json!(c))).await;
        let other = app.page(ADA, "ENG", "Other", Some(&json!(p))).await;
        let url = |id: Uuid| format!("/api/v1/docs/pages/{id}");
        let one = app.ok(ADA, Method::DELETE, &url(other), None).await;
        assert_eq!(one["trashed"], json!(1));
        let group = app.ok(ADA, Method::DELETE, &url(p), None).await;
        assert_eq!(group["trashed"], json!(3));
        let trash = app
            .ok(ADA, Method::GET, "/api/v1/docs/trash?space=ENG", None)
            .await;
        let groups: Vec<(Value, Value)> = trash["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| (i["title"].clone(), i["descendants"].clone()))
            .collect();
        assert_eq!(
            groups,
            [(json!("Parent"), json!(2)), (json!("Other"), json!(0))]
        );
        assert_eq!(trash["items"][0]["deleted_by"]["id"], json!(ADA));
        let all = app.ok(ROOT, Method::GET, "/api/v1/docs/trash", None).await;
        assert_eq!(titles(&all), ["Other", "Parent"]);
        let (status, _) = app
            .call(CAROL, Method::POST, &format!("{}/restore", url(p)), None)
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let landed = app
            .ok(ADA, Method::POST, &format!("{}/restore", url(other)), None)
            .await;
        assert_eq!(landed["parent_id"], Value::Null);
        let tree = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(top_titles(&tree), ["Overview", "Other"]);
        app.ok(ADA, Method::POST, &format!("{}/restore", url(p)), None)
            .await;
        app.ok(ADA, Method::GET, &url(g), None).await;
        app.ok(ADA, Method::DELETE, &url(c), None).await;
        let back = app
            .ok(ADA, Method::POST, &format!("{}/restore", url(c)), None)
            .await;
        assert_eq!(back["parent_id"], json!(p));
        let trash = app
            .ok(ADA, Method::GET, "/api/v1/docs/trash?space=ENG", None)
            .await;
        assert_eq!(trash["items"], json!([]));
        app.db.close().await;
    }

    #[tokio::test]
    async fn templates_check_their_fields_filter_by_category_and_refuse_to_widen_a_page() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(BOB, "OPS", None).await;
        let tpl = "/api/v1/docs/templates";
        let create = |body: Value| {
            let app = &app;
            async move { app.call(ADA, Method::POST, tpl, Some(body)).await }
        };
        for bad in [
            json!({"space_key": "ENG", "name": " "}),
            json!({"space_key": "ENG", "name": "n".repeat(201)}),
            json!({"space_key": "ENG", "name": "ok", "category": "c".repeat(65)}),
            json!({"space_key": "ENG", "name": "ok", "description": "d".repeat(2001)}),
            json!({"space_key": "ENG", "name": "ok", "icon": "i".repeat(65)}),
            json!({"space_key": "ENG", "name": "ok", "markdown": "x", "content": {"type": "doc"}}),
        ] {
            let (status, body) = create(bad.clone()).await;
            assert_eq!(
                (status, code(&body)),
                (StatusCode::BAD_REQUEST, "docs_template_invalid"),
                "{bad}"
            );
        }
        let (status, _) = create(
            json!({"space_key": "ENG", "name": "n".repeat(200), "category": "c".repeat(64),
            "description": "d".repeat(2000), "icon": "i".repeat(64)}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let (status, _) =
            create(json!({"space_key": "ENG", "name": "Retro", "category": "meetings"})).await;
        assert_eq!(status, StatusCode::CREATED);
        let meetings = app
            .ok(
                ADA,
                Method::GET,
                &format!("{tpl}?space=ENG&category=meetings"),
                None,
            )
            .await;
        assert_eq!(titles_named(&meetings), ["Retro"]);
        let paged = app
            .ok(ADA, Method::GET, &format!("{tpl}?space=ENG&limit=1"), None)
            .await;
        assert_eq!(paged["items"].as_array().map(Vec::len), Some(1));
        assert!(paged["next_cursor"].is_string());
        let secret = app.page(ADA, "ENG", "Secret", None).await;
        app.restrict(
            secret,
            &[(person(ADA), Level::Admin), (person(BOB), Level::Edit)],
        )
        .await;
        let from = json!({"space_key": "ENG", "name": "From page", "from_page_id": secret});
        let (status, body) = create(
            json!({"space_key": "ENG", "name": "Dry", "from_page_id": secret, "dry_run": true}),
        )
        .await;
        assert_eq!((status, body), (StatusCode::OK, json!({"widens": true})));
        let (status, body) = create(from.clone()).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_template_widens")
        );
        let mut widen = from;
        widen["widen"] = json!(true);
        let (status, made) = create(widen).await;
        assert_eq!(status, StatusCode::CREATED);
        let read = app
            .ok(ADA, Method::GET, &format!("{tpl}/{}", id(&made)), None)
            .await;
        assert!(
            read["content"].to_string().contains("body of Secret"),
            "{read}"
        );
        let open = app.page(ADA, "ENG", "Open", None).await;
        let (status, _) =
            create(json!({"space_key": "ENG", "name": "Open", "from_page_id": open})).await;
        assert_eq!(status, StatusCode::CREATED);
        let (status, _) = app
            .call(
                BOB,
                Method::POST,
                &format!("{tpl}/{}/use", id(&made)),
                Some(json!({"space_key": "OPS"})),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let used = app
            .ok(
                ADA,
                Method::POST,
                &format!("{tpl}/{}/use", id(&made)),
                Some(json!({"space_key": "OPS", "title": "Mine"})),
            )
            .await;
        assert_eq!(used["title"], json!("Mine"));
        app.db.close().await;
    }

    #[tokio::test]
    async fn page_patches_check_each_field_and_owner_changes_need_admin() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let url = format!("/api/v1/docs/pages/{a}");
        for (bad, want) in [
            (json!({"width": "huge"}), "docs_width_invalid"),
            (json!({"status": "gone"}), "docs_status_invalid"),
            (json!({"title": "t".repeat(501)}), "docs_text_too_long"),
            (json!({"icon": "i".repeat(65)}), "docs_text_too_long"),
            (json!({"owner_id": Uuid::now_v7()}), "docs_owner_invalid"),
        ] {
            let (status, body) = app.call(ADA, Method::PATCH, &url, Some(bad.clone())).await;
            assert_eq!(
                (status, code(&body)),
                (StatusCode::BAD_REQUEST, want),
                "{bad}"
            );
        }
        let set = app
            .ok(
                BOB,
                Method::PATCH,
                &url,
                Some(json!({"title": "  Renamed  ", "icon": "i".repeat(64),
                "width": "full", "status": "archived", "verified": true})),
            )
            .await;
        assert_eq!(set["title"], json!("Renamed"));
        assert_eq!(set["icon"], json!("i".repeat(64)));
        assert_eq!(
            (set["width"].clone(), set["status"].clone()),
            (json!("full"), json!("archived"))
        );
        assert_eq!(set["verified"]["by"]["id"], json!(BOB));
        assert_eq!(set["updated_by"]["id"], json!(BOB));
        let kept = app
            .ok(ADA, Method::PATCH, &url, Some(json!({"width": "wide"})))
            .await;
        assert_eq!(
            (kept["title"].clone(), kept["status"].clone()),
            (json!("Renamed"), json!("archived"))
        );
        assert_eq!(kept["verified"]["by"]["id"], json!(BOB));
        let cleared = app
            .ok(
                ADA,
                Method::PATCH,
                &url,
                Some(json!({"icon": "", "verified": false})),
            )
            .await;
        assert_eq!(
            (cleared["icon"].clone(), cleared["verified"].clone()),
            (Value::Null, Value::Null)
        );
        let (status, _) = app
            .call(BOB, Method::PATCH, &url, Some(json!({"owner_id": BOB})))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let owned = app
            .ok(ADA, Method::PATCH, &url, Some(json!({"owner_id": BOB})))
            .await;
        assert_eq!(owned["owner"]["id"], json!(BOB));
        let (status, _) = app
            .call(CAROL, Method::PATCH, &url, Some(json!({"title": "No"})))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let fields: Vec<Value> = sqlx::query_scalar(
            "SELECT data->'fields' FROM omz.audit_log WHERE action = 'docs.page_updated' ORDER BY id",
        )
        .fetch_all(&app.pool)
        .await
        .unwrap();
        assert_eq!(
            fields.first(),
            Some(&json!(["title", "icon", "width", "verified", "status"]))
        );
        assert_eq!(fields.last(), Some(&json!(["owner_id"])));
        app.db.close().await;
    }

    impl App {
        async fn cached(&self, who: Uuid, uri: &str, etag: &str) -> StatusCode {
            let mut request = Request::get(uri)
                .header(header::IF_NONE_MATCH, etag)
                .body(Body::empty())
                .unwrap();
            request.extensions_mut().insert(actor(who));
            self.router.clone().oneshot(request).await.unwrap().status()
        }
    }

    fn item<'a>(list: &'a Value, title: &str) -> &'a Value {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["title"] == json!(title))
            .unwrap()
    }

    #[tokio::test]
    async fn reads_hide_what_you_cannot_view_and_hang_orphans_under_what_you_can() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let top = app.page(ADA, "ENG", "Top", None).await;
        let hidden = app.page(ADA, "ENG", "Hidden", Some(&json!(top))).await;
        let orphan = app.page(ADA, "ENG", "Orphan", Some(&json!(hidden))).await;
        let deep = app.page(ADA, "ENG", "Deep", Some(&json!(orphan))).await;
        let open = app.space_acl("ENG").await;
        app.restrict(hidden, &[(person(ADA), Level::Admin)]).await;
        app.own_acl(orphan, open).await;
        app.page(ADA, "ENG", "Seen", Some(&json!(top))).await;
        let old = app.page(ADA, "ENG", "Old", Some(&json!(top))).await;
        app.ok(
            ADA,
            Method::PATCH,
            &format!("/api/v1/docs/pages/{old}"),
            Some(json!({"status": "archived"})),
        )
        .await;
        let tree_uri = "/api/v1/docs/spaces/ENG/tree";
        let (_, ada_tree, ada_tag) = app.raw(ADA, Method::GET, tree_uri, None).await;
        let (_, bob_tree, bob_tag) = app.raw(BOB, Method::GET, tree_uri, None).await;
        assert_ne!(ada_tag, bob_tag);
        assert_ne!(ada_tree["tree_rev"], bob_tree["tree_rev"]);
        assert_eq!(
            app.cached(BOB, tree_uri, &bob_tag).await,
            StatusCode::NOT_MODIFIED
        );
        assert_eq!(app.cached(BOB, tree_uri, &ada_tag).await, StatusCode::OK);
        assert_eq!(
            titles(&ada_tree),
            ["Deep", "Hidden", "Orphan", "Overview", "Seen", "Top"]
        );
        assert_eq!(
            titles(&bob_tree),
            ["Deep", "Orphan", "Overview", "Seen", "Top"]
        );
        let o = item(&bob_tree, "Orphan");
        assert_eq!(
            (o["parent_id"].clone(), o["detached"].clone()),
            (json!(top), json!(true))
        );
        assert_eq!(item(&ada_tree, "Orphan")["detached"], json!(false));
        assert_eq!(item(&ada_tree, "Hidden")["restricted"], json!(true));
        assert_eq!(item(&bob_tree, "Top")["child_count"], json!(2));
        let archived = app
            .ok(
                ADA,
                Method::GET,
                &format!("{tree_uri}?include=archived"),
                None,
            )
            .await;
        assert_eq!(item(&archived, "Old")["status"], json!("archived"));
        let kids = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/children"),
                None,
            )
            .await;
        assert_eq!(titles(&kids), ["Old", "Seen"]);
        let first = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/children?limit=1"),
                None,
            )
            .await;
        assert_eq!(titles(&first), ["Hidden"]);
        let cursor = first["next_cursor"].as_str().unwrap().to_owned();
        let rest = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/children?limit=5&cursor={cursor}"),
                None,
            )
            .await;
        assert_eq!(titles(&rest), ["Old", "Seen"]);
        assert_eq!(rest["next_cursor"], Value::Null);
        let up = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{deep}/ancestors"),
                None,
            )
            .await;
        let names: Vec<&Value> = up["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| &a["title"])
            .collect();
        assert_eq!(names, [&json!("Top"), &json!("Orphan")]);
        let summary = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{orphan}?format=none"),
                None,
            )
            .await;
        assert_eq!(summary["parent_id"], Value::Null);
        let down = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/descendants?depth=5"),
                None,
            )
            .await;
        assert!(!down.to_string().contains("Deep"), "{down}");
        let down = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/descendants?depth=3"),
                None,
            )
            .await;
        assert!(down.to_string().contains("Deep"), "{down}");
        let shallow = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/descendants?depth=2"),
                None,
            )
            .await;
        assert!(!shallow.to_string().contains("Deep"), "{shallow}");
        let one = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/descendants?depth=0"),
                None,
            )
            .await;
        assert!(
            one.to_string().contains("Hidden") && !one.to_string().contains("Orphan"),
            "{one}"
        );
        let most = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{top}/descendants?depth=9"),
                None,
            )
            .await;
        assert!(most.to_string().contains("Deep"), "{most}");
        app.bulk_children("ENG", deep, 500).await;
        let full = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{deep}/descendants"),
                None,
            )
            .await;
        assert_eq!(
            (
                full["items"].as_array().map(Vec::len),
                full["truncated"].clone()
            ),
            (Some(500), json!(false))
        );
        app.page(ADA, "ENG", "One more", Some(&json!(deep))).await;
        let over = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{deep}/descendants"),
                None,
            )
            .await;
        assert_eq!(
            (
                over["items"].as_array().map(Vec::len),
                over["truncated"].clone()
            ),
            (Some(500), json!(true))
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn stars_and_recent_pages_follow_access_order_and_filters() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        app.space(ADA, "OPS", None).await;
        let a = app.page(ADA, "ENG", "Alpha", None).await;
        let b = app.page(ADA, "OPS", "Beta", None).await;
        let c = app.page(ADA, "ENG", "Gamma", None).await;
        let star = |p: Uuid| format!("/api/v1/docs/pages/{p}/star");
        assert_eq!(
            app.ok(BOB, Method::PUT, &star(a), None).await,
            json!({"starred": true})
        );
        app.ok(BOB, Method::PUT, &star(b), None).await;
        app.ok(BOB, Method::PUT, "/api/v1/docs/spaces/OPS/star", None)
            .await;
        let list = app.ok(BOB, Method::GET, "/api/v1/docs/starred", None).await;
        let kinds: Vec<(Value, Value)> = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| {
                (
                    i["kind"].clone(),
                    if i["kind"] == json!("page") {
                        i["page"]["title"].clone()
                    } else {
                        i["space"]["key"].clone()
                    },
                )
            })
            .collect();
        assert_eq!(
            kinds,
            [
                (json!("space"), json!("OPS")),
                (json!("page"), json!("Beta")),
                (json!("page"), json!("Alpha"))
            ]
        );
        let first = app
            .ok(BOB, Method::GET, "/api/v1/docs/starred?limit=2", None)
            .await;
        let cursor = first["next_cursor"].as_str().unwrap().to_owned();
        let rest = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/starred?limit=2&cursor={cursor}"),
                None,
            )
            .await;
        assert_eq!(rest["items"][0]["page"]["title"], json!("Alpha"));
        app.restrict(b, &[(person(ADA), Level::Admin)]).await;
        let after = app.ok(BOB, Method::GET, "/api/v1/docs/starred", None).await;
        assert_eq!(after["items"].as_array().map(Vec::len), Some(2));
        let me = app.ok(BOB, Method::GET, "/api/v1/docs/me", None).await;
        assert_eq!(me["counts"]["starred"], json!(2));
        let (status, _) = app.call(BOB, Method::PUT, &star(b), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.ok(
            ADA,
            Method::DELETE,
            &format!("/api/v1/docs/pages/{c}"),
            None,
        )
        .await;
        let (status, _) = app.call(BOB, Method::PUT, &star(c), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = app
            .call(BOB, Method::PUT, "/api/v1/docs/spaces/NOPE/star", None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            app.ok(BOB, Method::DELETE, &star(a), None).await,
            json!({"starred": false})
        );
        assert_eq!(
            app.ok(BOB, Method::DELETE, &star(a), None).await,
            json!({"starred": false})
        );
        app.ok(
            ADA,
            Method::POST,
            &format!("/api/v1/docs/pages/{c}/restore"),
            None,
        )
        .await;
        let d = app.page(ADA, "OPS", "Delta", None).await;
        for p in [a, d, c] {
            app.ok(BOB, Method::GET, &format!("/api/v1/docs/pages/{p}"), None)
                .await;
        }
        recent::record(&app.pool, BOB, d, true).await.unwrap();
        let recent = app.ok(BOB, Method::GET, "/api/v1/docs/recent", None).await;
        let order: Vec<&Value> = recent["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| &v["title"])
            .collect();
        assert_eq!(order, [&json!("Delta"), &json!("Gamma"), &json!("Alpha")]);
        assert_eq!(
            titles(
                &app.ok(BOB, Method::GET, "/api/v1/docs/recent?space=ENG", None)
                    .await
            ),
            ["Alpha", "Gamma"]
        );
        assert_eq!(
            titles(
                &app.ok(BOB, Method::GET, "/api/v1/docs/recent?edited=true", None)
                    .await
            ),
            ["Delta"]
        );
        let page = app
            .ok(BOB, Method::GET, "/api/v1/docs/recent?limit=1", None)
            .await;
        let cursor = page["next_cursor"].as_str().unwrap().to_owned();
        let next = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/recent?limit=1&cursor={cursor}"),
                None,
            )
            .await;
        assert_eq!(titles(&next), ["Gamma"]);
        app.restrict(c, &[(person(ADA), Level::Admin)]).await;
        assert_eq!(
            titles(&app.ok(BOB, Method::GET, "/api/v1/docs/recent", None).await),
            ["Alpha", "Delta"]
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn personal_spaces_take_a_free_key_come_back_when_deleted_and_survive_a_race() {
        let Some(app) = app().await else {
            return;
        };
        app.ok(BOB, Method::GET, "/api/v1/docs/me", None).await;
        sqlx::query("UPDATE omz.docs_spaces SET key = '~ada' WHERE owner_id = $1")
            .bind(BOB)
            .execute(&app.pool)
            .await
            .unwrap();
        let me = |who| {
            let app = &app;
            async move { app.ok(who, Method::GET, "/api/v1/docs/me", None).await }
        };
        let (one, two) = tokio::join!(me(ADA), me(ADA));
        assert_eq!(one["personal_space"]["key"], json!("~ada1"));
        assert_eq!(one["personal_space"]["name"], json!("Ada"));
        assert_eq!(one["personal_space"]["id"], two["personal_space"]["id"]);
        let space = id(&one["personal_space"]);
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM omz.docs_spaces WHERE owner_id = $1")
                .bind(ADA)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        assert_eq!(count, 1);
        sqlx::query("UPDATE omz.docs_spaces SET deleted_at = now() WHERE id = $1")
            .bind(space)
            .execute(&app.pool)
            .await
            .unwrap();
        let back = me(ADA).await;
        assert_eq!(id(&back["personal_space"]), space);
        let restored: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_restored' AND target = $1",
        )
        .bind(format!("space:{space}"))
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!(restored, 1);
        me(ADA).await;
        let made: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_created' AND target = $1",
        )
        .bind(format!("space:{space}"))
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!(made, 1);
        app.db.close().await;
    }

    #[tokio::test]
    async fn pages_are_made_from_each_format_placed_among_siblings_and_read_by_section() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let pages = "/api/v1/docs/pages";
        let make = |body: Value| {
            let app = &app;
            async move { app.call(ADA, Method::POST, pages, Some(body)).await }
        };
        let doc = json!({"type": "doc", "content": [
            {"type": "heading", "attrs": {"level": 1, "blockId": "blk-h1"}, "content": [{"type": "text", "text": "One"}]},
            {"type": "paragraph", "attrs": {"blockId": "blk-p1"}, "content": [{"type": "text", "text": "first"}]},
            {"type": "heading", "attrs": {"level": 1, "blockId": "blk-h2"}, "content": [{"type": "text", "text": "Two"}]},
            {"type": "paragraph", "attrs": {"blockId": "blk-p2"}, "content": [{"type": "text", "text": "second"}]}
        ]});
        let fixed = Uuid::now_v7();
        let (status, j) = make(
            json!({"id": fixed, "space_key": "ENG", "title": "Json", "format": "json",
            "content": doc, "width": "wide", "icon": "x"}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{j}");
        assert_eq!(
            (id(&j), j["width"].clone(), j["icon"].clone()),
            (fixed, json!("wide"), json!("x"))
        );
        assert_eq!(j["outline"].as_array().map(Vec::len), Some(2));
        let (status, body) = make(json!({"id": fixed, "space_key": "ENG", "title": "Again"})).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_id_taken")
        );
        let (status, h) = make(
            json!({"space_key": "ENG", "title": "Html", "format": "html",
            "content": "<h1>Head</h1><p>para</p>", "before_id": fixed}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{h}");
        let (status, m) = make(
            json!({"space_key": "ENG", "title": "Md", "format": "markdown",
            "content": "# Md", "after_id": fixed}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{m}");
        let tree = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(top_titles(&tree), ["Overview", "Html", "Json", "Md"]);
        for (bad, want) in [
            (
                json!({"space_key": "ENG", "format": "json", "content": {"type": "nope"}}),
                "docs_invalid_content",
            ),
            (
                json!({"space_key": "ENG", "width": "huge"}),
                "docs_width_invalid",
            ),
            (
                json!({"space_key": "ENG", "title": "t".repeat(501)}),
                "docs_text_too_long",
            ),
        ] {
            let (status, body) = make(bad.clone()).await;
            assert_eq!(
                (status, code(&body)),
                (StatusCode::BAD_REQUEST, want),
                "{bad}"
            );
        }
        let (status, body) = make(json!({"space_key": "ENG", "format": "markdown",
            "content": "x".repeat(4 * 1024 * 1024 + 1)}))
        .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::PAYLOAD_TOO_LARGE, "docs_content_too_large")
        );
        let url = format!("{pages}/{fixed}");
        let one = app
            .ok(
                ADA,
                Method::GET,
                &format!("{url}?format=markdown&block=blk-h1"),
                None,
            )
            .await;
        let one = one["content"].as_str().unwrap();
        assert!(one.contains("first") && !one.contains("second"), "{one}");
        let text = app
            .ok(ADA, Method::GET, &format!("{url}?format=text"), None)
            .await;
        assert_eq!(text["content"], json!("One\nfirst\nTwo\nsecond"));
        let html = app
            .ok(
                ADA,
                Method::GET,
                &format!("{url}?format=html&block=blk-p2"),
                None,
            )
            .await;
        let html = html["content"].as_str().unwrap();
        assert!(html.contains("second") && !html.contains("first"), "{html}");
        let none = app
            .ok(ADA, Method::GET, &format!("{url}?format=none"), None)
            .await;
        assert_eq!(
            (none["format"].clone(), none["content"].clone()),
            (json!("none"), Value::Null)
        );
        let (status, _) = app
            .call(ADA, Method::GET, &format!("{url}?block=nope"), None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = app
            .call(ADA, Method::GET, &format!("{url}?format=pdf"), None)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let read = app
            .ok(
                ADA,
                Method::GET,
                &format!("{pages}/{}?format=markdown", id(&h)),
                None,
            )
            .await;
        assert!(read["content"].as_str().unwrap().contains("para"), "{read}");
        app.db.close().await;
    }

    #[tokio::test]
    async fn a_tree_past_twenty_thousand_pages_is_cut_and_says_so() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "ENG", None).await;
        let p = app.page(ADA, "ENG", "Parent", None).await;
        app.bulk_children("ENG", p, 19_998).await;
        let full = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(
            (
                full["items"].as_array().map(Vec::len),
                full["truncated"].clone()
            ),
            (Some(20_000), json!(false))
        );
        app.page(ADA, "ENG", "Last", None).await;
        let cut = app
            .ok(ADA, Method::GET, "/api/v1/docs/spaces/ENG/tree", None)
            .await;
        assert_eq!(
            (
                cut["items"].as_array().map(Vec::len),
                cut["truncated"].clone()
            ),
            (Some(20_000), json!(true))
        );
        assert_eq!(cut["next_cursor"], Value::Null);
        app.db.close().await;
    }

    #[tokio::test]
    async fn space_writes_check_kind_name_text_and_admin_grants_and_audit_real_changes() {
        let Some(app) = app().await else {
            return;
        };
        let spaces = "/api/v1/docs/spaces";
        for (bad, status, want) in [
            (
                json!({"key": "ENG", "name": "E", "kind": "wiki"}),
                StatusCode::BAD_REQUEST,
                "docs_space_kind_invalid",
            ),
            (
                json!({"key": "ENG", "name": "  "}),
                StatusCode::BAD_REQUEST,
                "docs_name_required",
            ),
            (
                json!({"key": "ENG", "name": "n".repeat(201)}),
                StatusCode::BAD_REQUEST,
                "docs_text_too_long",
            ),
            (
                json!({"key": "ENG", "name": "E", "description": "d".repeat(4001)}),
                StatusCode::BAD_REQUEST,
                "docs_text_too_long",
            ),
            (
                json!({"key": "ENG", "name": "E", "icon": "i".repeat(65)}),
                StatusCode::BAD_REQUEST,
                "docs_text_too_long",
            ),
            (
                json!({"key": "ENG", "name": "E", "grants": [{"principal": person(ADA), "level": "edit"}]}),
                StatusCode::UNPROCESSABLE_ENTITY,
                "docs_space_no_admin",
            ),
            (
                json!({"key": "ENG", "name": "E", "grants": [{"principal": person(BOB), "level": "admin"}]}),
                StatusCode::CONFLICT,
                "docs_access_lockout",
            ),
        ] {
            let (got, body) = app.call(ADA, Method::POST, spaces, Some(bad.clone())).await;
            assert_eq!((got, code(&body)), (status, want), "{bad}");
        }
        let (status, mine) = app
            .call(ADA, Method::POST, spaces, Some(json!({"kind": "personal"})))
            .await;
        assert_eq!(
            (status, mine["key"].clone()),
            (StatusCode::CREATED, json!("~ada"))
        );
        let (status, _) = app
            .call(ADA, Method::POST, spaces, Some(json!({"kind": "personal"})))
            .await;
        assert_eq!(status, StatusCode::OK);
        let made = app
            .ok(
                ROOT,
                Method::POST,
                spaces,
                Some(json!({"key": "ENG", "name": "n".repeat(200),
                "description": "d".repeat(4000), "icon": "i".repeat(64),
                "grants": [{"principal": person(ADA), "level": "admin"}]})),
            )
            .await;
        assert_eq!(made["icon"], json!("i".repeat(64)));
        let url = format!("{spaces}/ENG");
        app.ok(
            ADA,
            Method::PATCH,
            &url,
            Some(json!({"name": "n".repeat(200), "icon": "", "archived": true})),
        )
        .await;
        let got = app.ok(ADA, Method::GET, &url, None).await;
        assert_eq!(
            (got["icon"].clone(), got["archived_at"].is_string()),
            (Value::Null, true)
        );
        let back = app
            .ok(
                ADA,
                Method::PATCH,
                &url,
                Some(json!({"archived": false, "description": "short"})),
            )
            .await;
        assert_eq!(
            (back["archived_at"].clone(), back["description"].clone()),
            (Value::Null, json!("short"))
        );
        let fields: Vec<Value> = sqlx::query_scalar(
            "SELECT data->'fields' FROM omz.audit_log WHERE action = 'docs.space_updated' ORDER BY id",
        )
        .fetch_all(&app.pool)
        .await
        .unwrap();
        assert_eq!(
            fields,
            [
                json!(["icon", "archived"]),
                json!(["description", "archived"])
            ]
        );
        app.db.close().await;
    }

    #[tokio::test]
    async fn walks_skip_the_trash_only_when_asked_and_deep_parents_take_no_more_levels() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "WALK", None).await;
        let acl = app.space_acl("WALK").await;
        let mut chain = vec![app.page(ADA, "WALK", "Top", None).await];
        for level in 1..=98 {
            let parent = chain.last().copied();
            let next: Uuid = sqlx::query_scalar(
                "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) \
                 SELECT id, $1, 'a', 'L' || $2::text, $3 FROM omz.docs_spaces WHERE key = 'WALK' \
                 RETURNING id",
            )
            .bind(parent)
            .bind(level)
            .bind(acl)
            .fetch_one(&app.pool)
            .await
            .unwrap();
            chain.push(next);
        }
        let (above, deepest) = (chain[97], chain[98]);
        sqlx::query("UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1")
            .bind(deepest)
            .execute(&app.pool)
            .await
            .unwrap();
        let mut tx = app.pool.begin().await.unwrap();
        let all = lock::down(&mut tx, above, lock::Below::All).await.unwrap();
        assert_eq!((all.ids, all.height), (vec![above, deepest], 1));
        let live = lock::down(&mut tx, above, lock::Below::Live).await.unwrap();
        assert_eq!((live.ids, live.height), (vec![above], 0));
        assert!(lock::fits_under(&mut tx, None, 1).await.is_ok());
        assert!(lock::fits_under(&mut tx, Some(above), 1).await.is_ok());
        let refused = lock::fits_under(&mut tx, Some(deepest), 1)
            .await
            .unwrap_err();
        assert_eq!(refused.body().error.code, "docs_tree_too_deep");
        tx.rollback().await.unwrap();
        app.db.close().await;
    }

    #[tokio::test]
    async fn a_purge_is_refused_while_a_live_page_sits_under_the_trashed_root() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "PURGE", None).await;
        let top = app.page(ADA, "PURGE", "Top", None).await;
        let child = app.page(ADA, "PURGE", "Child", Some(&json!(top))).await;
        app.ok(
            ADA,
            Method::DELETE,
            &format!("/api/v1/docs/pages/{top}"),
            None,
        )
        .await;
        sqlx::query("UPDATE omz.docs_pages SET deleted_at = NULL, trash_root = NULL WHERE id = $1")
            .bind(child)
            .execute(&app.pool)
            .await
            .unwrap();
        let forever = format!("/api/v1/docs/pages/{top}/forever");
        let (status, body) = app.call(ADA, Method::DELETE, &forever, None).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "docs_not_trashed")
        );
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM omz.docs_pages WHERE id = ANY($1)")
                .bind(vec![top, child])
                .fetch_one(&app.pool)
                .await
                .unwrap();
        assert_eq!(left, 2);
        app.db.close().await;
    }

    #[tokio::test]
    async fn create_and_update_answer_the_page_without_its_content_or_a_visit() {
        let Some(app) = app().await else {
            return;
        };
        app.space(ADA, "BARE", None).await;
        let body = json!({"space_key": "BARE", "title": "Bare", "format": "markdown",
            "content": "# Bare\n\nsome words"});
        let created = app
            .ok(ADA, Method::POST, "/api/v1/docs/pages", Some(body))
            .await;
        assert_eq!(created["title"], "Bare");
        assert!(
            created.get("content").is_none_or(Value::is_null),
            "{created}"
        );
        let page = format!("/api/v1/docs/pages/{}", id(&created));
        let patched = app
            .ok(
                ADA,
                Method::PATCH,
                &page,
                Some(json!({"title": "Bare two"})),
            )
            .await;
        assert_eq!(patched["title"], "Bare two");
        assert!(
            patched.get("content").is_none_or(Value::is_null),
            "{patched}"
        );
        let visits: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.docs_visits")
            .fetch_one(&app.pool)
            .await
            .unwrap();
        assert_eq!(visits, 0);
        app.db.close().await;
    }

    #[tokio::test]
    async fn a_template_page_lands_where_asked_and_waits_for_the_template_space_lock() {
        let Some(app) = app().await else {
            return;
        };
        let src = app.space(ADA, "TSRC", None).await;
        app.space(ADA, "TDST", None).await;
        let made = app
            .ok(
                ADA,
                Method::POST,
                "/api/v1/docs/templates",
                Some(json!({"space_key": "TSRC", "name": "Runbook", "icon": "📘", "markdown": "# Steps"})),
            )
            .await;
        assert_eq!(made["icon"], json!("📘"));
        let used = format!("/api/v1/docs/templates/{}/use", id(&made));
        let x = app.page(ADA, "TDST", "X", None).await;
        let c1 = app.page(ADA, "TDST", "C1", Some(&json!(x))).await;
        let c2 = app.page(ADA, "TDST", "C2", Some(&json!(x))).await;
        let space_id = Uuid::parse_str(src["id"].as_str().unwrap()).unwrap();
        let mut held = app.pool.begin().await.unwrap();
        for k in lock::key_set(&[space_id]) {
            sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
                .bind(0x0D0C_7EE0_i32)
                .bind(k)
                .execute(&mut *held)
                .await
                .unwrap();
        }
        let body = json!({"space_key": "TDST", "parent_id": x, "after_id": c1, "title": "U1"});
        let (status, answer) = app.call(ADA, Method::POST, &used, Some(body.clone())).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::SERVICE_UNAVAILABLE, "docs_tree_busy")
        );
        held.rollback().await.unwrap();
        app.ok(ADA, Method::POST, &used, Some(body)).await;
        let before = json!({"space_key": "TDST", "parent_id": x, "before_id": c2, "title": "U2"});
        app.ok(ADA, Method::POST, &used, Some(before)).await;
        let kids = app
            .ok(
                ADA,
                Method::GET,
                &format!("/api/v1/docs/pages/{x}/children"),
                None,
            )
            .await;
        let order: Vec<&str> = kids["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|k| k["title"].as_str())
            .collect();
        assert_eq!(order, ["C1", "U1", "U2", "C2"]);
        app.db.close().await;
    }
}
