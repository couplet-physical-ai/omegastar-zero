#[cfg(test)]
#[expect(clippy::too_many_lines, reason = "each test walks one flow end to end")]
mod tests {
    use std::env;
    use std::str::FromStr;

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
    use url::form_urlencoded;
    use uuid::Uuid;

    const ADA: Uuid = Uuid::from_u128(0xa1);
    const BOB: Uuid = Uuid::from_u128(0xb2);
    const CAROL: Uuid = Uuid::from_u128(0xc3);
    const ROOT: Uuid = Uuid::from_u128(0xd4);
    const ENG: Uuid = Uuid::from_u128(0x100);

    struct App {
        admin: PgPool,
        name: String,
        router: Router,
        pool: PgPool,
    }

    fn modules() -> Vec<ModuleSpec> {
        vec![
            omz_identity::spec(),
            omz_people::spec(),
            omz_notify::spec(),
            crate::spec(),
        ]
    }

    fn membership(_: &AppState, _: Uuid) -> MembershipFuture<'_> {
        Box::pin(async move {
            Ok(Membership {
                email: String::new(),
                groups: Vec::new(),
            })
        })
    }

    async fn app() -> Option<App> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_docs_access_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy()
            .to_string();
        let state = AppState::new(Config::default(), modules(), setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&url).await.unwrap())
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
        let router = (crate::spec().routes)(state);
        Some(App {
            admin,
            name,
            router,
            pool,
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

    fn person(id: Uuid) -> String {
        format!("person:{id}")
    }

    fn code(v: &Value) -> &str {
        v["error"]["code"].as_str().unwrap_or_default()
    }

    fn levels(v: &Value) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = v["grants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| {
                (
                    g["principal"].as_str().unwrap().to_owned(),
                    g["level"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        out.sort();
        out
    }

    impl App {
        async fn send(
            &self,
            who: Uuid,
            (method, uri): (Method, &str),
            body: Option<Value>,
            if_match: Option<&str>,
        ) -> (StatusCode, Value, String) {
            let mut request = Request::builder().method(method).uri(uri);
            if body.is_some() {
                request = request.header(header::CONTENT_TYPE, "application/json");
            }
            if let Some(tag) = if_match {
                request = request.header(header::IF_MATCH, tag);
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
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
                etag,
            )
        }

        async fn call(
            &self,
            who: Uuid,
            method: Method,
            uri: &str,
            body: Option<Value>,
        ) -> (StatusCode, Value) {
            let (status, value, _) = self.send(who, (method, uri), body, None).await;
            (status, value)
        }

        async fn ok(&self, who: Uuid, method: Method, uri: &str, body: Option<Value>) -> Value {
            let (status, value) = self.call(who, method.clone(), uri, body).await;
            assert!(status.is_success(), "{method} {uri}: {status} {value}");
            value
        }

        async fn page(&self, who: Uuid, key: &str, title: &str, parent: Option<Uuid>) -> Uuid {
            let body = json!({"space_key": key, "title": title, "parent_id": parent,
                "format": "markdown", "content": format!("# {title}\n\nbody of {title}")});
            let made = self
                .ok(who, Method::POST, "/api/v1/docs/pages", Some(body))
                .await;
            Uuid::parse_str(made["id"].as_str().unwrap()).unwrap()
        }

        async fn count(&self, sql: &'static str, id: &str) -> i64 {
            sqlx::query_scalar(sql)
                .bind(id)
                .fetch_one(&self.pool)
                .await
                .unwrap()
        }

        async fn shares(&self, who: Uuid) -> i64 {
            sqlx::query_scalar(
                "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND kind = 'docs.share'",
            )
            .bind(who)
            .fetch_one(&self.pool)
            .await
            .unwrap()
        }

        async fn close(self) {
            drop(self.router);
            self.pool.close().await;
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    const SPACE: &str = "/api/v1/docs/spaces/ENG/access";

    async fn space_refusals(app: &App) {
        let grant = |p: &str, l: &str| json!({"principal": p, "level": l});
        let cases = [
            (
                ADA,
                json!({"grants": [grant(&person(BOB), "admin")]}),
                "docs_acl_lockout",
            ),
            (
                ADA,
                json!({"grants": [grant(&person(BOB), "admin")], "force": true}),
                "docs_acl_lockout",
            ),
            (
                ADA,
                json!({"grants": [grant("everyone", "edit"), grant(&person(ADA), "edit")]}),
                "docs_acl_no_admin",
            ),
            (ADA, json!({"grants": []}), "docs_acl_no_admin"),
            (
                ROOT,
                json!({"grants": [grant(&person(ADA), "admin")]}),
                "docs_acl_lockout",
            ),
            (
                ROOT,
                json!({"grants": [grant("everyone", "view")], "force": true}),
                "docs_acl_no_admin",
            ),
            (
                ADA,
                json!({"grants": [grant(&person(ADA), "admin")], "if_match": "\"stale\""}),
                "docs_access_stale",
            ),
        ];
        for (who, body, want) in cases {
            let (status, v) = app.call(who, Method::PUT, SPACE, Some(body.clone())).await;
            assert_eq!((status, code(&v)), (StatusCode::CONFLICT, want), "{body}");
        }
        let (status, v) = app
            .call(BOB, Method::PUT, SPACE, Some(json!({"grants": []})))
            .await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::FORBIDDEN, "docs_level_required")
        );
        let body = json!({"grants": [grant(&person(ADA), "admin")]});
        let (status, v, _) = app
            .send(ADA, (Method::PUT, SPACE), Some(body), Some("W/\"stale\""))
            .await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::CONFLICT, "docs_access_stale")
        );
        let body = json!({"grants": [grant(&person(ADA), "admin")], "extra": 1});
        let (status, _) = app.call(ADA, Method::PUT, SPACE, Some(body)).await;
        assert!(status.is_client_error(), "{status}");
    }

    #[tokio::test]
    async fn space_access_is_read_by_viewers_and_replaced_by_admins_keeping_one() {
        let Some(app) = app().await else {
            return;
        };
        app.ok(
            ADA,
            Method::POST,
            "/api/v1/docs/spaces",
            Some(json!({"key": "ENG", "name": "Eng"})),
        )
        .await;
        let (status, read, header_tag) = app.send(ADA, (Method::GET, SPACE), None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(read["etag"].as_str(), Some(header_tag.as_str()));
        assert_eq!(
            (read["my_level"].as_str(), read["can_manage"].as_bool()),
            (Some("admin"), Some(true))
        );
        let department = format!("department:{ENG}");
        assert_eq!(
            levels(&read),
            vec![
                (department.clone(), "edit".to_owned()),
                ("everyone".to_owned(), "view".to_owned()),
                (person(ADA), "admin".to_owned()),
            ]
        );
        let bob = app.ok(BOB, Method::GET, SPACE, None).await;
        assert_eq!(
            (bob["my_level"].as_str(), bob["can_manage"].as_bool()),
            (Some("edit"), Some(false))
        );
        assert_eq!(bob["etag"], read["etag"]);
        space_refusals(&app).await;
        let unchanged = app.ok(ADA, Method::GET, SPACE, None).await;
        assert_eq!(unchanged["etag"], read["etag"]);
        let body = json!({"grants": [{"principal": format!("Person:{}", ADA.to_string().to_uppercase()),
            "level": "admin"}, {"principal": person(CAROL), "level": "view"}], "if_match": read["etag"]});
        let (status, after, tag) = app.send(ADA, (Method::PUT, SPACE), Some(body), None).await;
        assert_eq!(status, StatusCode::OK, "{after}");
        assert_eq!(after["etag"].as_str(), Some(tag.as_str()));
        assert_ne!(after["etag"], read["etag"]);
        assert_eq!(
            levels(&after),
            vec![
                (person(ADA), "admin".to_owned()),
                (person(CAROL), "view".to_owned())
            ]
        );
        assert_eq!(after.get("stored_pending"), None);
        assert_eq!(
            (
                app.shares(CAROL).await,
                app.shares(BOB).await,
                app.shares(ADA).await
            ),
            (1, 0, 0)
        );
        let (status, _) = app
            .call(BOB, Method::GET, "/api/v1/docs/spaces/ENG", None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let audits = app
            .count(
                "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_access_changed' AND target LIKE $1",
                "space:%",
            )
            .await;
        assert_eq!(audits, 1);
        let body =
            json!({"grants": [{"principal": person(CAROL), "level": "admin"}], "force": true});
        let forced = app.ok(ROOT, Method::PUT, SPACE, Some(body)).await;
        assert_eq!(levels(&forced), vec![(person(CAROL), "admin".to_owned())]);
        let (status, _) = app.call(ADA, Method::GET, SPACE, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        app.ok(ADA, Method::GET, "/api/v1/docs/me", None).await;
        let body = json!({"grants": [{"principal": person(ADA), "level": "admin"},
            {"principal": person(BOB), "level": "view"}]});
        let (status, v) = app
            .call(
                ADA,
                Method::PUT,
                "/api/v1/docs/spaces/~ada/access",
                Some(body),
            )
            .await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::CONFLICT, "docs_personal_space_private")
        );
        app.close().await;
    }

    async fn bob_refusals(app: &App, uri: &str) {
        let refused = [
            json!({"restricted": true, "grants": []}),
            json!({"restricted": true}),
            json!({"restricted": true, "grants": [{"principal": person(CAROL), "level": "admin"}]}),
            json!({"restricted": true, "grants": [{"principal": person(BOB), "level": "edit"}], "force": true}),
            json!({"restricted": false}),
        ];
        for body in refused {
            let (status, v) = app.call(BOB, Method::PUT, uri, Some(body.clone())).await;
            assert_eq!(
                (status, code(&v)),
                (StatusCode::CONFLICT, "docs_acl_lockout"),
                "{body}"
            );
        }
        let (status, v) = app
            .call(CAROL, Method::PUT, uri, Some(json!({"restricted": false})))
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    }

    #[tokio::test]
    async fn a_restriction_covers_the_subtree_keeps_an_admin_and_lifts_again() {
        let Some(app) = app().await else {
            return;
        };
        app.ok(
            ADA,
            Method::POST,
            "/api/v1/docs/spaces",
            Some(json!({"key": "ENG", "name": "Eng"})),
        )
        .await;
        let p = app.page(ADA, "ENG", "Payroll", None).await;
        let child = app.page(ADA, "ENG", "Salaries", Some(p)).await;
        let uri = format!("/api/v1/docs/pages/{p}/access");
        let open = app.ok(CAROL, Method::GET, &uri, None).await;
        assert_eq!(
            (
                open["restricted"].as_bool(),
                open["inherits_from"]["kind"].as_str()
            ),
            (Some(false), Some("space"))
        );
        assert_eq!(open["my_level"].as_str(), Some("view"));
        let body = json!({"restricted": true, "grants": [{"principal": person(BOB), "level": "admin"}],
            "if_match": open["etag"]});
        let (status, shut, tag) = app.send(ADA, (Method::PUT, &uri), Some(body), None).await;
        assert_eq!(status, StatusCode::OK, "{shut}");
        assert_eq!(shut["etag"].as_str(), Some(tag.as_str()));
        assert_eq!(shut["restricted"].as_bool(), Some(true));
        assert_eq!(shut["inherits_from"]["kind"].as_str(), Some("page"));
        assert_eq!(shut["inherits_from"]["page"]["id"], json!(p));
        assert_eq!(
            (shut["my_level"].as_str(), shut["can_manage"].as_bool()),
            (Some("admin"), Some(true))
        );
        assert_eq!(levels(&shut), vec![(person(BOB), "admin".to_owned())]);
        assert_eq!(
            levels(&json!({"grants": shut["space_admins"]})),
            vec![(person(ADA), "admin".to_owned())]
        );
        assert_eq!(app.shares(BOB).await, 1);
        for page in [p, child] {
            let (status, _) = app
                .call(
                    CAROL,
                    Method::GET,
                    &format!("/api/v1/docs/pages/{page}"),
                    None,
                )
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{page}");
        }
        let child_access = app
            .ok(
                BOB,
                Method::GET,
                &format!("/api/v1/docs/pages/{child}/access"),
                None,
            )
            .await;
        assert_eq!(child_access["restricted"].as_bool(), Some(false));
        assert_eq!(child_access["inherits_from"]["page"]["id"], json!(p));
        bob_refusals(&app, &uri).await;
        let stale = json!({"restricted": true, "grants": [{"principal": person(BOB), "level": "admin"}],
            "if_match": open["etag"]});
        let (status, v) = app.call(BOB, Method::PUT, &uri, Some(stale)).await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::CONFLICT, "docs_access_stale")
        );
        let shouted = format!("Person:{}", BOB.to_string().to_uppercase());
        let body = json!({"restricted": true, "grants": [{"principal": shouted, "level": "admin"},
            {"principal": person(CAROL), "level": "view"}]});
        let widened = app.ok(BOB, Method::PUT, &uri, Some(body)).await;
        assert_eq!(widened["my_level"].as_str(), Some("admin"));
        assert_eq!((app.shares(CAROL).await, app.shares(BOB).await), (1, 1));
        app.ok(
            CAROL,
            Method::GET,
            &format!("/api/v1/docs/pages/{child}"),
            None,
        )
        .await;
        let own_acl: Uuid = sqlx::query_scalar("SELECT acl_id FROM omz.docs_pages WHERE id = $1")
            .bind(p)
            .fetch_one(&app.pool)
            .await
            .unwrap();
        let lifted = app
            .ok(ADA, Method::PUT, &uri, Some(json!({"restricted": false})))
            .await;
        assert_eq!(
            (
                lifted["restricted"].as_bool(),
                lifted["inherits_from"]["kind"].as_str()
            ),
            (Some(false), Some("space"))
        );
        let (gone, child_on_space): (i64, bool) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM omz.docs_acls WHERE id = $1), \
                    (SELECT p.acl_id = s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
                     WHERE p.id = $2)",
        )
        .bind(own_acl)
        .bind(child)
        .fetch_one(&app.pool)
        .await
        .unwrap();
        assert_eq!((gone, child_on_space), (0, true));
        let audits = app
            .count("SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_access_changed' AND target = $1", &format!("page:{p}"))
            .await;
        assert_eq!(audits, 3);
        let again = app
            .ok(ADA, Method::PUT, &uri, Some(json!({"restricted": false})))
            .await;
        assert_eq!(again["etag"], lifted["etag"]);
        app.ok(ADA, Method::GET, "/api/v1/docs/me", None).await;
        let mine = app.page(ADA, "~ada", "Diary", None).await;
        let body = json!({"restricted": true, "grants": [{"principal": person(ADA), "level": "admin"},
            {"principal": person(BOB), "level": "view"}]});
        let (status, v) = app
            .call(
                ADA,
                Method::PUT,
                &format!("/api/v1/docs/pages/{mine}/access"),
                Some(body),
            )
            .await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::CONFLICT, "docs_personal_space_private")
        );
        app.close().await;
    }

    #[tokio::test]
    async fn resolve_finds_visible_pages_and_hides_the_rest_alike() {
        let Some(app) = app().await else {
            return;
        };
        app.ok(
            ADA,
            Method::POST,
            "/api/v1/docs/spaces",
            Some(json!({"key": "ENG", "name": "Eng"})),
        )
        .await;
        let open = app.page(ADA, "ENG", "Runbook", None).await;
        let hidden = app.page(ADA, "ENG", "Secret", None).await;
        let body =
            json!({"restricted": true, "grants": [{"principal": person(ADA), "level": "admin"}]});
        app.ok(
            ADA,
            Method::PUT,
            &format!("/api/v1/docs/pages/{hidden}/access"),
            Some(body),
        )
        .await;
        sqlx::query(
            "INSERT INTO omz.docs_import_map (source, source_kind, source_id, target_id) \
             VALUES ('confluence', 'page', '4242', $1)",
        )
        .bind(open)
        .execute(&app.pool)
        .await
        .unwrap();
        let q = |link: &str| format!("/api/v1/docs/resolve?url={}", urlencoding(link));
        for link in [
            format!("https://omz.example.org/docs/pages/{open}"),
            format!("/docs/d/{open}"),
            format!("/app/docs/ENG/{open}"),
            open.to_string(),
            "https://example.atlassian.net/wiki/spaces/ENG/pages/4242/Runbook".to_owned(),
            "https://example.atlassian.net/wiki/display/ENG/runbook".to_owned(),
        ] {
            let found = app.ok(CAROL, Method::GET, &q(&link), None).await;
            assert_eq!(found["page"]["id"], json!(open), "{link}");
            assert_eq!(found["page"]["title"].as_str(), Some("Runbook"));
            assert_eq!(found["page"]["space_key"].as_str(), Some("ENG"));
            assert_eq!(found["restricted"], json!(false));
        }
        for link in [
            format!("/docs/pages/{hidden}"),
            format!("/docs/pages/{}", Uuid::now_v7()),
            "https://example.atlassian.net/wiki/display/ENG/Secret".to_owned(),
            "https://example.com/elsewhere".to_owned(),
        ] {
            let none = app.ok(CAROL, Method::GET, &q(&link), None).await;
            assert_eq!(none, json!({"page": null, "restricted": false}), "{link}");
        }
        let seen = app
            .ok(ADA, Method::GET, &q(&format!("/docs/d/{hidden}")), None)
            .await;
        assert_eq!(seen["page"]["id"], json!(hidden));
        let (status, _) = app
            .call(ADA, Method::GET, "/api/v1/docs/resolve", None)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = app
            .call(ADA, Method::GET, &q(&"a".repeat(8193)), None)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        app.close().await;
    }

    #[tokio::test]
    async fn a_row_lock_held_past_the_lock_timeout_is_a_retryable_db_busy() {
        let Some(app) = app().await else {
            return;
        };
        app.ok(
            ADA,
            Method::POST,
            "/api/v1/docs/spaces",
            Some(json!({"key": "ENG", "name": "Eng"})),
        )
        .await;
        let p = app.page(ADA, "ENG", "Hot", None).await;
        let star = format!("/api/v1/docs/pages/{p}/star");
        let mut holder = app.pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM omz.docs_pages WHERE id = $1 FOR UPDATE")
            .bind(p)
            .execute(&mut *holder)
            .await
            .unwrap();
        let (status, v) = app.call(BOB, Method::PUT, &star, None).await;
        assert_eq!(
            (status, code(&v)),
            (StatusCode::SERVICE_UNAVAILABLE, "db_busy"),
            "{v}"
        );
        holder.rollback().await.unwrap();
        let starred = app.ok(BOB, Method::PUT, &star, None).await;
        assert_ne!(starred, Value::Null);
        app.close().await;
    }

    fn urlencoding(s: &str) -> String {
        form_urlencoded::byte_serialize(s.as_bytes()).collect()
    }
}
