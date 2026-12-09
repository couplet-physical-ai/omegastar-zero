#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;

    use axum::body::{Body, to_bytes};
    use axum::http::header::{CONTENT_TYPE, HeaderValue};
    use axum::http::{Request, StatusCode};
    use axum::response::Response;
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config, Db, run_migrations};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::handlers;

    struct TestDb {
        admin: PgPool,
        name: String,
        url: String,
        db: Db,
    }

    struct SpaceSeed<'a> {
        key: &'a str,
        visibility: &'a str,
        members: Vec<Uuid>,
        groups: Vec<&'a str>,
    }

    struct PageSeed<'a> {
        space: &'a str,
        title: &'a str,
        parent: Option<Uuid>,
        markdown: &'a str,
    }

    impl TestDb {
        async fn create() -> Option<Self> {
            let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
                eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
                return None;
            };
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_docs_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let options = PgConnectOptions::from_str(&base).unwrap().database(&name);
            let url = options.to_url_lossy().to_string();
            let db = Db::connect(&url).await.unwrap();
            run_migrations(&db, &[&omz_core::MIGRATOR, crate::spec().migrator.unwrap()])
                .await
                .unwrap();
            Some(Self {
                admin,
                name,
                url,
                db,
            })
        }

        async fn close(self) {
            self.db.pool().close().await;
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    fn actor(id: Uuid, roles: &[&str]) -> omz_core::Actor {
        omz_core::Actor::User {
            id,
            email: "reader@example.org".to_owned(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    async fn test_router(test_db: &TestDb) -> axum::Router {
        let state =
            AppState::new(Config::default(), vec![crate::spec()], setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&test_db.url).await.unwrap())
            .await
            .unwrap();
        handlers::routes(state)
    }

    async fn send(
        router: &axum::Router,
        actor: &omz_core::Actor,
        method: &str,
        uri: &str,
        body: Value,
    ) -> Response {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
            .body(Body::from(body.to_string()))
            .unwrap();
        request.extensions_mut().insert(actor.clone());
        router.clone().oneshot(request).await.unwrap()
    }

    async fn request_status(
        router: &axum::Router,
        actor: &omz_core::Actor,
        method: &str,
        uri: &str,
        body: Value,
    ) -> StatusCode {
        send(router, actor, method, uri, body).await.status()
    }

    async fn send_multipart(router: &axum::Router, actor: &omz_core::Actor, uri: &str) -> Response {
        let multipart = b"--omzdocs-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"readme.txt\"\r\nContent-Type: text/plain\r\n\r\ndocs attachment\r\n--omzdocs-boundary--\r\n";
        let mut request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("multipart/form-data; boundary=omzdocs-boundary"),
            )
            .body(Body::from(&multipart[..]))
            .unwrap();
        request.extensions_mut().insert(actor.clone());
        router.clone().oneshot(request).await.unwrap()
    }

    async fn body(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn search_count(router: &axum::Router, actor: &omz_core::Actor, query: &str) -> usize {
        body(send(router, actor, "GET", query, Value::Null).await)
            .await
            .as_array()
            .unwrap()
            .len()
    }

    async fn create_space(
        router: &axum::Router,
        actor: &omz_core::Actor,
        seed: SpaceSeed<'_>,
    ) -> Value {
        body(send(
            router,
            actor,
            "POST",
            "/api/v1/docs/spaces",
            json!({"key":seed.key,"name":seed.key,"description":"test","visibility":seed.visibility,"members":seed.members,"groups":seed.groups}),
        ).await).await
    }

    async fn create_page(
        router: &axum::Router,
        actor: &omz_core::Actor,
        seed: PageSeed<'_>,
    ) -> Value {
        let path = format!("/api/v1/docs/spaces/{}/pages", seed.space);
        body(
            send(
                router,
                actor,
                "POST",
                &path,
                json!({"title":seed.title,"parent_id":seed.parent,"content":seed.markdown}),
            )
            .await,
        )
        .await
    }

    async fn assert_cycle_moves_are_rejected(
        router: &axum::Router,
        owner: &omz_core::Actor,
        root_id: Uuid,
        child_id: Uuid,
    ) {
        let cyclic_move = send(
            router,
            owner,
            "POST",
            &format!("/api/v1/docs/pages/{root_id}/move"),
            json!({"parent_id":child_id,"position":10}),
        )
        .await;
        assert_eq!(cyclic_move.status(), StatusCode::BAD_REQUEST);
        let cyclic_save = send(
            router,
            owner,
            "PUT",
            &format!("/api/v1/docs/pages/{root_id}"),
            json!({"title":"Root","parent_id":child_id,"version":1,"format":"markdown","content":"root text"}),
        )
        .await;
        assert_eq!(cyclic_save.status(), StatusCode::BAD_REQUEST);
    }

    async fn invalid_parent_status(router: &axum::Router, owner: &omz_core::Actor) -> StatusCode {
        send(
            router,
            owner,
            "POST",
            "/api/v1/docs/spaces/notes/pages",
            json!({"title":"Orphan","parent_id":Uuid::now_v7(),"content":"orphan"}),
        )
        .await
        .status()
    }

    fn id(value: &Value) -> Uuid {
        Uuid::parse_str(value.get("id").and_then(Value::as_str).unwrap()).unwrap()
    }

    async fn docs_db() -> Option<(TestDb, axum::Router)> {
        let test_db = TestDb::create().await?;
        let router = test_router(&test_db).await;
        Some((test_db, router))
    }

    async fn verify_space_update_and_access(
        router: &axum::Router,
        owner: &omz_core::Actor,
        member_id: Uuid,
    ) {
        let updated = send(
            router,
            owner,
            "PATCH",
            "/api/v1/docs/spaces/notes",
            json!({"name":"Updated notes","description":"edited","icon":"book"}),
        )
        .await;
        assert_eq!(updated.status(), StatusCode::OK);
        let updated = body(updated).await;
        assert_eq!(updated["name"], "Updated notes");
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let access = send(
            router,
            &admin,
            "PUT",
            "/api/v1/docs/spaces/notes/access",
            json!({"visibility":"members","members":[member_id],"groups":["writers"]}),
        )
        .await;
        assert_eq!(access.status(), StatusCode::OK);
        assert_eq!(body(access).await["visibility"], "members");
        let spaces =
            body(send(router, &admin, "GET", "/api/v1/docs/spaces", Value::Null).await).await;
        assert_eq!(spaces.as_array().unwrap().len(), 1);
        assert_eq!(spaces[0]["key"], "notes");

        verify_group_key_limits(router, &admin).await;
    }

    async fn verify_group_key_limits(router: &axum::Router, admin: &omz_core::Actor) {
        let empty_group = send(
            router,
            admin,
            "PUT",
            "/api/v1/docs/spaces/notes/access",
            json!({"visibility":"members","members":[],"groups":[""]}),
        )
        .await;
        assert_eq!(empty_group.status(), StatusCode::BAD_REQUEST);
        let maximum_group = send(
            router,
            admin,
            "PUT",
            "/api/v1/docs/spaces/notes/access",
            json!({"visibility":"members","members":[],"groups":["x".repeat(200)]}),
        )
        .await;
        assert_eq!(maximum_group.status(), StatusCode::OK);
        let oversized_group = send(
            router,
            admin,
            "PUT",
            "/api/v1/docs/spaces/notes/access",
            json!({"visibility":"members","members":[],"groups":["x".repeat(201)]}),
        )
        .await;
        assert_eq!(oversized_group.status(), StatusCode::BAD_REQUEST);
    }

    async fn verify_page_read_recent(
        router: &axum::Router,
        owner: &omz_core::Actor,
        page_id: Uuid,
    ) {
        let path = format!("/api/v1/docs/pages/{page_id}?format=markdown");
        let page = body(send(router, owner, "GET", &path, Value::Null).await).await;
        assert!(page["markdown"].as_str().is_some());
        let recent =
            body(send(router, owner, "GET", "/api/v1/docs/me/recent", Value::Null).await).await;
        assert_eq!(recent.as_array().unwrap().len(), 1);
        assert_eq!(recent[0]["id"], page_id.to_string());
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        send(
            router,
            &admin,
            "GET",
            &format!("/api/v1/docs/pages/{page_id}?format=json"),
            Value::Null,
        )
        .await;
        let admin_recent =
            body(send(router, &admin, "GET", "/api/v1/docs/me/recent", Value::Null).await).await;
        assert_eq!(admin_recent.as_array().unwrap().len(), 1);
        assert_eq!(admin_recent[0]["id"], page_id.to_string());
    }

    async fn verify_comment(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let path = format!("/api/v1/docs/pages/{page_id}/comments");
        let comment = body(
            send(
                router,
                owner,
                "POST",
                &path,
                json!({"anchor_text":"hello","body":"Review this"}),
            )
            .await,
        )
        .await;
        let comment_id = id(&comment);
        let resolved = send(
            router,
            owner,
            "PUT",
            &format!("{path}/{comment_id}"),
            json!({"resolved":true}),
        )
        .await;
        assert_eq!(resolved.status(), StatusCode::NO_CONTENT);
        let comments = body(send(router, owner, "GET", &path, Value::Null).await).await;
        assert_eq!(comments[0]["resolved"], true);
    }

    async fn verify_favorite(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let path = format!("/api/v1/docs/pages/{page_id}/favorite");
        let favorite = send(router, owner, "PUT", &path, Value::Null).await;
        assert_eq!(favorite.status(), StatusCode::NO_CONTENT);
        let favorites = body(
            send(
                router,
                owner,
                "GET",
                "/api/v1/docs/me/favorites",
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(favorites.as_array().unwrap().len(), 1);
        let removed = send(router, owner, "DELETE", &path, Value::Null).await;
        assert_eq!(removed.status(), StatusCode::NO_CONTENT);
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let admin_favorite = send(router, &admin, "PUT", &path, Value::Null).await;
        assert_eq!(admin_favorite.status(), StatusCode::NO_CONTENT);
        let admin_favorites = body(
            send(
                router,
                &admin,
                "GET",
                "/api/v1/docs/me/favorites",
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(admin_favorites.as_array().unwrap().len(), 1);
    }

    async fn verify_template(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let template = body(
            send(
                router,
                owner,
                "POST",
                "/api/v1/docs/spaces/notes/templates",
                json!({"page_id":page_id,"title":"Seed","description":"copy"}),
            )
            .await,
        )
        .await;
        let templates = body(
            send(
                router,
                owner,
                "GET",
                "/api/v1/docs/spaces/notes/templates",
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(templates.as_array().unwrap().len(), 1);
        assert_eq!(templates[0]["id"], template["id"]);
        let outsider = actor(Uuid::now_v7(), &["docs:write"]);
        let hidden = send(
            router,
            &outsider,
            "POST",
            &format!("/api/v1/docs/templates/{}/pages", id(&template)),
            json!({"title":"Hidden","parent_id":null}),
        )
        .await;
        assert_eq!(hidden.status(), StatusCode::NOT_FOUND);
        let created = body(
            send(
                router,
                owner,
                "POST",
                &format!("/api/v1/docs/templates/{}/pages", id(&template)),
                json!({"title":"From seed","parent_id":null}),
            )
            .await,
        )
        .await;
        assert_eq!(created["plain_text"], "hello world");
    }

    async fn verify_attachment(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let path = format!("/api/v1/docs/pages/{page_id}/attachments");
        let uploaded = send_multipart(router, owner, &path).await;
        assert_eq!(uploaded.status(), StatusCode::CREATED);
        let attachment_id = id(&body(uploaded).await);
        let download = send(
            router,
            owner,
            "GET",
            &format!("/api/v1/docs/attachments/{attachment_id}"),
            Value::Null,
        )
        .await;
        assert_eq!(download.headers().get(CONTENT_TYPE).unwrap(), "text/plain");
        assert_eq!(
            to_bytes(download.into_body(), 1024).await.unwrap().as_ref(),
            b"docs attachment"
        );
    }

    async fn verify_trash_restore(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let trashed = send(
            router,
            owner,
            "DELETE",
            &format!("/api/v1/docs/pages/{page_id}"),
            Value::Null,
        )
        .await;
        assert_eq!(trashed.status(), StatusCode::NO_CONTENT);
        let trash = body(send(router, owner, "GET", "/api/v1/docs/trash", Value::Null).await).await;
        assert!(
            trash
                .as_array()
                .unwrap()
                .iter()
                .any(|page| page["id"] == page_id.to_string())
        );
        let restored = send(
            router,
            owner,
            "POST",
            &format!("/api/v1/docs/trash/{page_id}/restore"),
            Value::Null,
        )
        .await;
        assert_eq!(restored.status(), StatusCode::NO_CONTENT);
    }

    async fn verify_trash_purge(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let trashed = send(
            router,
            owner,
            "DELETE",
            &format!("/api/v1/docs/pages/{page_id}"),
            Value::Null,
        )
        .await;
        assert_eq!(trashed.status(), StatusCode::NO_CONTENT);
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let trashed =
            body(send(router, &admin, "GET", "/api/v1/docs/trash", Value::Null).await).await;
        assert!(
            trashed
                .as_array()
                .unwrap()
                .iter()
                .any(|page| page["id"] == page_id.to_string())
        );
        let purged = send(
            router,
            &admin,
            "POST",
            &format!("/api/v1/docs/trash/{page_id}/purge"),
            Value::Null,
        )
        .await;
        assert_eq!(purged.status(), StatusCode::NO_CONTENT);
        let gone = send(
            router,
            owner,
            "GET",
            &format!("/api/v1/docs/pages/{page_id}"),
            Value::Null,
        )
        .await;
        assert_eq!(gone.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn openapi_has_namespaced_operations_and_multipart_attachment_schema() {
        use utoipa::OpenApi;

        let document = serde_json::to_value(handlers::ApiDoc::openapi()).unwrap();
        let paths = document.get("paths").unwrap().as_object().unwrap();
        assert!(paths.contains_key("/api/v1/docs/search"));
        assert_eq!(
            paths["/api/v1/docs/search"]["get"]["operationId"],
            "docs.search"
        );
        assert_eq!(
            paths["/api/v1/docs/pages/{id}"]["get"]["operationId"],
            "docs.page_get"
        );
        for path in paths.values() {
            if let Some(operations) = path.as_object() {
                for operation in operations.values() {
                    assert!(
                        operation["operationId"]
                            .as_str()
                            .unwrap()
                            .starts_with("docs.")
                    );
                }
            }
        }
        assert!(paths["/api/v1/docs/pages/{id}/attachments"]["post"]["requestBody"]["content"]["multipart/form-data"].is_object());
    }

    #[tokio::test]
    async fn comments_favorites_templates_attachments_space_and_trash_apis_work() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        let member_id = Uuid::now_v7();
        create_space(
            &router,
            &owner,
            SpaceSeed {
                key: "notes",
                visibility: "everyone",
                members: Vec::new(),
                groups: Vec::new(),
            },
        )
        .await;
        let page = create_page(
            &router,
            &owner,
            PageSeed {
                space: "notes",
                title: "Root",
                parent: None,
                markdown: "hello world",
            },
        )
        .await;
        let page_id = id(&page);
        verify_space_update_and_access(&router, &owner, member_id).await;
        verify_page_read_recent(&router, &owner, page_id).await;
        verify_comment(&router, &owner, page_id).await;
        verify_favorite(&router, &owner, page_id).await;
        verify_template(&router, &owner, page_id).await;
        verify_attachment(&router, &owner, page_id).await;
        verify_trash_restore(&router, &owner, page_id).await;
        verify_trash_purge(&router, &owner, page_id).await;
        let audit_count = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM omz.audit_log WHERE action LIKE 'docs.%'",
        )
        .fetch_one(test_db.db.pool())
        .await
        .unwrap();
        assert!(audit_count > 0);
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn page_tree_move_and_order_use_postgres() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        create_space(
            &router,
            &owner,
            SpaceSeed {
                key: "notes",
                visibility: "everyone",
                members: Vec::new(),
                groups: Vec::new(),
            },
        )
        .await;
        let root = create_page(
            &router,
            &owner,
            PageSeed {
                space: "notes",
                title: "Root",
                parent: None,
                markdown: "root text",
            },
        )
        .await;
        let child = create_page(
            &router,
            &owner,
            PageSeed {
                space: "notes",
                title: "Child",
                parent: Some(id(&root)),
                markdown: "child text",
            },
        )
        .await;
        assert_eq!(
            invalid_parent_status(&router, &owner).await,
            StatusCode::BAD_REQUEST
        );
        assert_cycle_moves_are_rejected(&router, &owner, id(&root), id(&child)).await;
        let response = send(
            &router,
            &owner,
            "POST",
            &format!("/api/v1/docs/pages/{}/move", id(&child)),
            json!({"parent_id":null,"position":10}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let tree = body(
            send(
                &router,
                &owner,
                "GET",
                "/api/v1/docs/spaces/notes/pages",
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(tree[0]["id"], child["id"]);
        assert_eq!(tree[0]["parent_id"], Value::Null);
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn revisions_restore_and_stale_saves_use_postgres() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        create_space(
            &router,
            &owner,
            SpaceSeed {
                key: "notes",
                visibility: "everyone",
                members: Vec::new(),
                groups: Vec::new(),
            },
        )
        .await;
        let page = create_page(
            &router,
            &owner,
            PageSeed {
                space: "notes",
                title: "Root",
                parent: None,
                markdown: "original",
            },
        )
        .await;
        let page_id = id(&page);
        let path = format!("/api/v1/docs/pages/{page_id}");
        let updated = send(&router, &owner, "PUT", &path, json!({"title":"Root v2","parent_id":null,"version":1,"format":"markdown","content":"updated"})).await;
        assert_eq!(updated.status(), StatusCode::OK);
        let revisions = body(
            send(
                &router,
                &owner,
                "GET",
                &format!("{path}/revisions"),
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(revisions[0]["title"], "Root");
        assert_eq!(revisions[0]["version"], 1);
        let conflict = send(&router, &owner, "PUT", &path, json!({"title":"Lost update","parent_id":null,"version":1,"format":"markdown","content":"stale"})).await;
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        let conflict = body(conflict).await;
        assert_eq!(conflict["latest"]["version"], 2);
        assert_eq!(conflict["latest"]["title"], "Root v2");
        let restored = send(
            &router,
            &owner,
            "POST",
            &format!("{path}/revisions/1/restore"),
            Value::Null,
        )
        .await;
        assert_eq!(restored.status(), StatusCode::OK);
        let restored = body(restored).await;
        assert_eq!(restored["title"], "Root");
        assert_eq!(restored["version"], 3);
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn search_filters_members_only_spaces_for_people_and_groups() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        let member_id = Uuid::now_v7();
        let outsider = actor(Uuid::now_v7(), &["docs:read"]);
        let space = create_space(
            &router,
            &owner,
            SpaceSeed {
                key: "private",
                visibility: "members",
                members: vec![member_id],
                groups: vec!["writers"],
            },
        )
        .await;
        assert_eq!(space["visibility"], "members");
        let secret_page = create_page(
            &router,
            &owner,
            PageSeed {
                space: "private",
                title: "Secret project",
                parent: None,
                markdown: "confidential text",
            },
        )
        .await;
        let page_uri = format!("/api/v1/docs/pages/{}", id(&secret_page));
        assert_eq!(
            request_status(&router, &outsider, "GET", &page_uri, Value::Null).await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request_status(
                &router,
                &outsider,
                "GET",
                "/api/v1/docs/spaces/private/pages",
                Value::Null,
            )
            .await,
            StatusCode::NOT_FOUND
        );
        let search_uri = "/api/v1/docs/search?q=Secret";
        assert_eq!(search_count(&router, &outsider, search_uri).await, 0);
        let member = actor(member_id, &["docs:read"]);
        assert_eq!(search_count(&router, &member, search_uri).await, 1);
        assert_eq!(
            request_status(&router, &member, "GET", &page_uri, Value::Null).await,
            StatusCode::OK
        );
        let group = actor(Uuid::now_v7(), &["docs:read", "writers"]);
        assert_eq!(search_count(&router, &group, search_uri).await, 1);
        assert_eq!(
            request_status(&router, &group, "GET", &page_uri, Value::Null).await,
            StatusCode::OK
        );
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        assert_eq!(search_count(&router, &admin, search_uri).await, 1);
        drop(router);
        test_db.close().await;
    }
}
