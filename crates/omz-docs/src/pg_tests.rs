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
            sqlx::query("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)")
                .execute(db.pool())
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
        send_multipart_named(router, actor, uri, "readme.txt").await
    }

    async fn send_multipart_named(
        router: &axum::Router,
        actor: &omz_core::Actor,
        uri: &str,
        file_name: &str,
    ) -> Response {
        let multipart = format!(
            "--omzdocs-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\nContent-Type: text/plain\r\n\r\ndocs attachment\r\n--omzdocs-boundary--\r\n"
        );
        let mut request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("multipart/form-data; boundary=omzdocs-boundary"),
            )
            .body(Body::from(multipart))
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

    /// The items of a whole list, which has no next page.
    fn items(mut list: Value) -> Value {
        assert_eq!(list["next_cursor"], Value::Null, "{list}");
        list["items"].take()
    }

    async fn search_count(router: &axum::Router, actor: &omz_core::Actor, query: &str) -> usize {
        body(send(router, actor, "GET", query, Value::Null).await).await["items"]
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
        verify_space_detail_limits(router, owner).await;
        verify_space_access_as_admin(router, member_id).await;
    }

    async fn verify_space_access_as_admin(router: &axum::Router, member_id: Uuid) {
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
        let spaces = items(
            body(send(router, &admin, "GET", "/api/v1/docs/spaces", Value::Null).await).await,
        );
        assert_eq!(spaces.as_array().unwrap().len(), 1);
        assert_eq!(spaces[0]["key"], "notes");
        verify_admin_page_list(router, &admin).await;
        verify_group_key_limits(router, &admin).await;
    }

    async fn verify_admin_page_list(router: &axum::Router, admin: &omz_core::Actor) {
        assert_eq!(
            request_status(
                router,
                admin,
                "GET",
                "/api/v1/docs/spaces/notes/pages",
                Value::Null,
            )
            .await,
            StatusCode::OK
        );
    }

    async fn verify_space_detail_limits(router: &axum::Router, owner: &omz_core::Actor) {
        let maximum = send(
            router,
            owner,
            "PATCH",
            "/api/v1/docs/spaces/notes",
            json!({"name":"n".repeat(200),"description":"d".repeat(4000),"icon":"i".repeat(100)}),
        )
        .await;
        assert_eq!(maximum.status(), StatusCode::OK);
        let invalid = [
            json!({"name":" ","description":"","icon":null}),
            json!({"name":"n".repeat(201),"description":"","icon":null}),
            json!({"name":"name","description":"d".repeat(4001),"icon":null}),
            json!({"name":"name","description":"","icon":"i".repeat(101)}),
        ];
        for input in invalid {
            assert_eq!(
                request_status(router, owner, "PATCH", "/api/v1/docs/spaces/notes", input,).await,
                StatusCode::BAD_REQUEST
            );
        }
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
        let recent = items(
            body(send(router, owner, "GET", "/api/v1/docs/me/recent", Value::Null).await).await,
        );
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
        let admin_recent = items(
            body(send(router, &admin, "GET", "/api/v1/docs/me/recent", Value::Null).await).await,
        );
        assert_eq!(admin_recent.as_array().unwrap().len(), 1);
        assert_eq!(admin_recent[0]["id"], page_id.to_string());
    }

    async fn verify_comment(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let path = format!("/api/v1/docs/pages/{page_id}/comments");
        let invalid = [
            json!({"anchor_text":null,"body":" "}),
            json!({"anchor_text":null,"body":"b".repeat(20_001)}),
            json!({"anchor_text":"a".repeat(2001),"body":"comment"}),
        ];
        for input in invalid {
            assert_eq!(
                request_status(router, owner, "POST", &path, input).await,
                StatusCode::BAD_REQUEST
            );
        }
        let maximum = send(
            router,
            owner,
            "POST",
            &path,
            json!({"anchor_text":"a".repeat(2000),"body":"b".repeat(20_000)}),
        )
        .await;
        assert_eq!(maximum.status(), StatusCode::CREATED);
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
        let comments = items(body(send(router, owner, "GET", &path, Value::Null).await).await);
        assert!(comments.as_array().unwrap().iter().any(|item| {
            item["id"] == comment_id.to_string() && item["resolved"].as_bool().unwrap_or_default()
        }));
    }

    async fn verify_favorite(router: &axum::Router, owner: &omz_core::Actor, page_id: Uuid) {
        let path = format!("/api/v1/docs/pages/{page_id}/favorite");
        let favorite = send(router, owner, "PUT", &path, Value::Null).await;
        assert_eq!(favorite.status(), StatusCode::NO_CONTENT);
        let favorites = items(
            body(
                send(
                    router,
                    owner,
                    "GET",
                    "/api/v1/docs/me/favorites",
                    Value::Null,
                )
                .await,
            )
            .await,
        );
        assert_eq!(favorites.as_array().unwrap().len(), 1);
        let removed = send(router, owner, "DELETE", &path, Value::Null).await;
        assert_eq!(removed.status(), StatusCode::NO_CONTENT);
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let admin_favorite = send(router, &admin, "PUT", &path, Value::Null).await;
        assert_eq!(admin_favorite.status(), StatusCode::NO_CONTENT);
        let admin_favorites = items(
            body(
                send(
                    router,
                    &admin,
                    "GET",
                    "/api/v1/docs/me/favorites",
                    Value::Null,
                )
                .await,
            )
            .await,
        );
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
        let templates = items(
            body(
                send(
                    router,
                    owner,
                    "GET",
                    "/api/v1/docs/spaces/notes/templates",
                    Value::Null,
                )
                .await,
            )
            .await,
        );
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
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let admin_page = send(
            router,
            &admin,
            "POST",
            &format!("/api/v1/docs/templates/{}/pages", id(&template)),
            json!({"title":"Administrator copy","parent_id":null}),
        )
        .await;
        assert_eq!(admin_page.status(), StatusCode::CREATED);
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
        let invalid_name = send_multipart_named(router, owner, &path, "../private.txt").await;
        assert_eq!(invalid_name.status(), StatusCode::BAD_REQUEST);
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
        let trash =
            items(body(send(router, owner, "GET", "/api/v1/docs/trash", Value::Null).await).await);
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
        let denied = send(
            router,
            owner,
            "POST",
            &format!("/api/v1/docs/trash/{page_id}/purge"),
            Value::Null,
        )
        .await;
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        let trashed =
            items(body(send(router, &admin, "GET", "/api/v1/docs/trash", Value::Null).await).await);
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
            paths["/api/v1/docs/search"]["get"]["responses"]["200"]["content"]["application/json"]
                ["schema"]["$ref"],
            "#/components/schemas/SearchPage"
        );
        let schemas = &document["components"]["schemas"];
        assert!(schemas["SearchPage"]["properties"]["next_cursor"].is_object());
        assert!(schemas["PersonRef"]["properties"]["name"].is_object());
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
    async fn space_create_validates_input_and_visibility() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let writer = actor(Uuid::now_v7(), &["docs:write"]);
        let invalid = [
            json!({"key":"","name":"Space","visibility":"everyone"}),
            json!({"key":"Upper","name":"Space","visibility":"everyone"}),
            json!({"key":"a".repeat(81),"name":"Space","visibility":"everyone"}),
            json!({"key":"invalid?","name":"Space","visibility":"everyone"}),
            json!({"key":"valid","name":" ","visibility":"everyone"}),
            json!({"key":"valid","name":"n".repeat(201),"visibility":"everyone"}),
            json!({"key":"valid","name":"Space","description":"d".repeat(4001),"visibility":"everyone"}),
        ];
        for input in invalid {
            assert_eq!(
                request_status(&router, &writer, "POST", "/api/v1/docs/spaces", input,).await,
                StatusCode::BAD_REQUEST
            );
        }
        let maximum = send(
            &router,
            &writer,
            "POST",
            "/api/v1/docs/spaces",
            json!({"key":"a".repeat(80),"name":"n".repeat(200),"description":"d".repeat(4000),"icon":"i".repeat(100),"visibility":"everyone"}),
        )
        .await;
        assert_eq!(maximum.status(), StatusCode::CREATED);
        let maximum = body(maximum).await;
        assert_eq!(maximum["visibility"], "everyone");
        assert_eq!(maximum["name"].as_str().unwrap().chars().count(), 200);
        let numeric_key = send(
            &router,
            &writer,
            "POST",
            "/api/v1/docs/spaces",
            json!({"key":"123","name":"Numeric key","visibility":"everyone"}),
        )
        .await;
        assert_eq!(numeric_key.status(), StatusCode::CREATED);
        let reader = actor(Uuid::now_v7(), &["docs:read"]);
        assert_eq!(
            request_status(
                &router,
                &reader,
                "POST",
                "/api/v1/docs/spaces",
                json!({"key":"denied","name":"Denied","visibility":"everyone"}),
            )
            .await,
            StatusCode::FORBIDDEN
        );
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn page_create_accepts_markdown_and_prosemirror_content() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let writer = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        create_space(
            &router,
            &writer,
            SpaceSeed {
                key: "notes",
                visibility: "everyone",
                members: Vec::new(),
                groups: Vec::new(),
            },
        )
        .await;
        let markdown = send(
            &router,
            &writer,
            "POST",
            "/api/v1/docs/spaces/notes/pages",
            json!({"title":"Markdown","parent_id":null,"content":"**markdown**"}),
        )
        .await;
        assert_eq!(markdown.status(), StatusCode::CREATED);
        assert_eq!(body(markdown).await["plain_text"], "markdown");
        let document = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"json body"}]}]});
        let json_page = send(
            &router,
            &writer,
            "POST",
            "/api/v1/docs/spaces/notes/pages",
            json!({"title":"x".repeat(500),"parent_id":null,"content":document}),
        )
        .await;
        assert_eq!(json_page.status(), StatusCode::CREATED);
        let json_page = body(json_page).await;
        assert_eq!(json_page["plain_text"], "json body");
        assert_eq!(json_page["content"]["type"], "doc");
        let invalid = [
            json!({"title":" ","parent_id":null,"content":"text"}),
            json!({"title":"x".repeat(501),"parent_id":null,"content":"text"}),
            json!({"title":"Bad JSON","parent_id":null,"content":{"type":"paragraph","content":[]}}),
        ];
        for input in invalid {
            assert_eq!(
                request_status(
                    &router,
                    &writer,
                    "POST",
                    "/api/v1/docs/spaces/notes/pages",
                    input,
                )
                .await,
                StatusCode::BAD_REQUEST
            );
        }
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn comments_favorites_templates_attachments_space_and_trash_apis_work() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner_id = Uuid::now_v7();
        let owner = actor(owner_id, &["docs:read", "docs:write"]);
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
        assert_eq!(page["created_by"], owner_id.to_string());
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
        let tree = items(
            body(
                send(
                    &router,
                    &owner,
                    "GET",
                    "/api/v1/docs/spaces/notes/pages",
                    Value::Null,
                )
                .await,
            )
            .await,
        );
        assert_eq!(tree[0]["id"], child["id"]);
        assert_eq!(tree[0]["parent_id"], Value::Null);
        drop(router);
        test_db.close().await;
    }

    #[tokio::test]
    async fn saves_without_changes_keep_the_version() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        let seed = SpaceSeed {
            key: "notes",
            visibility: "everyone",
            members: Vec::new(),
            groups: Vec::new(),
        };
        create_space(&router, &owner, seed).await;
        let page = |title| PageSeed {
            space: "notes",
            title,
            parent: None,
            markdown: "original",
        };
        let parent = id(&create_page(&router, &owner, page("Parent")).await);
        let path = format!(
            "/api/v1/docs/pages/{}",
            id(&create_page(&router, &owner, page("Root")).await)
        );
        let base = json!({"title":"Root","parent_id":null,"version":1,"format":"markdown","content":"original"});
        let mut expected = 1;
        for (field, value, changes) in [
            ("title", json!("Root"), false),
            ("position", json!(7), true),
            ("position", json!(7), false),
            ("parent_id", json!(parent), true),
            ("parent_id", json!(parent), false),
            ("content", json!("changed"), true),
            ("content", json!("changed"), false),
            ("title", json!("Renamed"), true),
            ("title", json!("Renamed"), false),
        ] {
            let mut save = base.clone();
            if let Some(last) = save.as_object_mut() {
                last.insert(field.to_owned(), value);
                last.insert("version".to_owned(), json!(expected));
                if expected > 1 {
                    last.insert("position".to_owned(), json!(7));
                }
                if expected > 2 {
                    last.insert("parent_id".to_owned(), json!(parent));
                }
                if expected > 3 {
                    last.insert("content".to_owned(), json!("changed"));
                }
            }
            let answer = send(&router, &owner, "PUT", &path, save).await;
            assert_eq!(answer.status(), StatusCode::OK, "{field}");
            expected += i64::from(changes);
            assert_eq!(body(answer).await["version"], expected, "{field} {changes}");
        }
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
        let revisions = items(
            body(
                send(
                    &router,
                    &owner,
                    "GET",
                    &format!("{path}/revisions"),
                    Value::Null,
                )
                .await,
            )
            .await,
        );
        assert_eq!(revisions.as_array().unwrap().len(), 2);
        assert_eq!(revisions[0]["title"], "Root v2");
        assert_eq!(revisions[0]["version"], 2);
        assert_eq!(revisions[0]["current"], true);
        assert_eq!(revisions[1]["title"], "Root");
        assert_eq!(revisions[1]["version"], 1);
        assert_eq!(revisions[1]["current"], false);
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

    async fn get(router: &axum::Router, actor: &omz_core::Actor, uri: &str) -> Value {
        body(send(router, actor, "GET", uri, Value::Null).await).await
    }

    async fn seed_page(
        router: &axum::Router,
        actor: &omz_core::Actor,
        space: &str,
        titles: &[&str],
    ) -> Vec<Uuid> {
        let seed = SpaceSeed {
            key: space,
            visibility: "everyone",
            members: Vec::new(),
            groups: Vec::new(),
        };
        create_space(router, actor, seed).await;
        let mut ids = Vec::new();
        for title in titles {
            let seed = PageSeed {
                space,
                title,
                parent: None,
                markdown: "on-call rota",
            };
            ids.push(id(&create_page(router, actor, seed).await));
        }
        ids
    }

    #[tokio::test]
    async fn authors_come_with_name_from_people() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let (writer_id, stranger_id) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, 'writer@example.org', 'Wren Writer')")
            .bind(writer_id)
            .execute(test_db.db.pool())
            .await
            .unwrap();
        let writer = actor(writer_id, &["docs:read", "docs:write"]);
        let stranger = actor(stranger_id, &["docs:read", "docs:write"]);
        let page_id = seed_page(&router, &writer, "team", &["Plan"]).await[0];
        let path = format!("/api/v1/docs/pages/{page_id}");
        let save = json!({"title":"Plan","parent_id":null,"version":1,"format":"markdown","content":"second"});
        assert_eq!(
            request_status(&router, &stranger, "PUT", &path, save).await,
            StatusCode::OK
        );
        let wren = json!({"id":writer_id,"email":"writer@example.org","name":"Wren Writer"});
        assert_eq!(
            get(&router, &writer, &path).await["last_editor"],
            Value::Null
        );
        let revisions = items(get(&router, &writer, &format!("{path}/revisions")).await);
        assert_eq!(revisions[0]["author"], Value::Null);
        assert_eq!(revisions[1]["author"], wren);
        let restore = format!("{path}/revisions/1/restore");
        assert_eq!(
            request_status(&router, &writer, "POST", &restore, Value::Null).await,
            StatusCode::OK
        );
        assert_eq!(get(&router, &writer, &path).await["last_editor"], wren);
        let comments = format!("{path}/comments");
        let comment = json!({"anchor_text":null,"body":"Looks good"});
        let created = body(send(&router, &writer, "POST", &comments, comment.clone()).await).await;
        assert_eq!(created["author"], wren);
        send(&router, &stranger, "POST", &comments, comment).await;
        let listed = items(get(&router, &writer, &comments).await);
        assert_eq!(listed[0]["author"], wren);
        assert_eq!(listed[1]["author"], Value::Null);
        drop(router);
        test_db.close().await;
    }

    fn titles(page: &Value) -> Vec<String> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["title"].as_str().unwrap().to_owned())
            .collect()
    }

    #[tokio::test]
    async fn search_pages_through_results_with_a_cursor() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let owner = actor(Uuid::now_v7(), &["docs:read", "docs:write"]);
        seed_page(
            &router,
            &owner,
            "wiki",
            &["Rota one", "Rota two", "Rota three"],
        )
        .await;
        let first = get(&router, &owner, "/api/v1/docs/search?q=rota&limit=2").await;
        assert_eq!(titles(&first).len(), 2);
        let cursor = first["next_cursor"].as_str().unwrap();
        let next = format!("/api/v1/docs/search?q=rota&limit=2&cursor={cursor}");
        let second = get(&router, &owner, &next).await;
        assert_eq!(titles(&second).len(), 1);
        assert_eq!(second["next_cursor"], Value::Null);
        let mut seen = [titles(&first), titles(&second)].concat();
        seen.sort();
        assert_eq!(seen, ["Rota one", "Rota three", "Rota two"]);
        let all = get(&router, &owner, "/api/v1/docs/search?q=rota").await;
        assert_eq!(titles(&all).len(), 3);
        assert_eq!(all["next_cursor"], Value::Null);
        let bad = "/api/v1/docs/search?q=rota&cursor=***";
        assert_eq!(
            request_status(&router, &owner, "GET", bad, Value::Null).await,
            StatusCode::BAD_REQUEST
        );
        drop(router);
        test_db.close().await;
    }
    async fn status_of(
        router: &axum::Router,
        who: &omz_core::Actor,
        method: &str,
        uri: &str,
        body: Value,
    ) -> StatusCode {
        request_status(router, who, method, uri, body).await
    }

    struct Crew {
        reader_id: Uuid,
        owner: omz_core::Actor,
        reader: omz_core::Actor,
        writer: omz_core::Actor,
        editor: omz_core::Actor,
        viewer: omz_core::Actor,
        outsider: omz_core::Actor,
    }

    const PLAN_PAGES: &str = "/api/v1/docs/spaces/plans/pages";
    const PLAN_TEMPLATES: &str = "/api/v1/docs/spaces/plans/templates";
    const PLAN_ACCESS: &str = "/api/v1/docs/spaces/plans/access";

    fn new_plan() -> Value {
        json!({"title":"Draft","parent_id":null,"content":"plan"})
    }

    async fn plans_space(router: &axum::Router, test_db: &TestDb) -> Crew {
        let (reader_id, writer_id) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, 'reed@example.org', 'Reed Reader')")
            .bind(reader_id)
            .execute(test_db.db.pool())
            .await
            .unwrap();
        let crew = Crew {
            reader_id,
            owner: actor(Uuid::now_v7(), &["docs:write"]),
            reader: actor(reader_id, &["docs:write"]),
            writer: actor(writer_id, &["docs:write"]),
            editor: actor(Uuid::now_v7(), &["docs:write", "editors"]),
            viewer: actor(Uuid::now_v7(), &["docs:write", "viewers"]),
            outsider: actor(Uuid::now_v7(), &["docs:write"]),
        };
        let members = json!([{"person_id":reader_id,"level":"read"}, writer_id]);
        let groups = json!([{"key":"viewers","level":"read"},{"key":"editors"}]);
        let space = json!({"key":"plans","name":"Plans","visibility":"members","icon":null,"members":members,"groups":groups});
        let created = send(router, &crew.owner, "POST", "/api/v1/docs/spaces", space).await;
        assert_eq!(created.status(), StatusCode::CREATED);
        let access = get(router, &crew.reader, PLAN_ACCESS).await;
        assert_eq!(access["visibility"], "members");
        let mut listed = access["members"].as_array().unwrap().clone();
        listed.sort_by_key(|member| member["level"].as_str().unwrap().to_owned());
        assert_eq!(listed[0]["person_id"], reader_id.to_string());
        assert_eq!(listed[0]["level"], "read");
        assert_eq!(listed[0]["person"]["name"], "Reed Reader");
        assert_eq!(listed[1]["person_id"], writer_id.to_string());
        assert_eq!(listed[1]["level"], "write");
        assert_eq!(listed[1]["person"], Value::Null);
        assert_eq!(
            access["groups"],
            json!([{"key":"editors","level":"write"},{"key":"viewers","level":"read"}])
        );
        assert_eq!(
            status_of(router, &crew.outsider, "GET", PLAN_ACCESS, Value::Null).await,
            StatusCode::NOT_FOUND
        );
        crew
    }

    type Case<'a> = (&'a omz_core::Actor, &'a str, String, Value, StatusCode);

    /// Sends each request in order and checks its status.
    async fn expect_statuses(router: &axum::Router, cases: Vec<Case<'_>>) {
        for (who, method, uri, body, want) in cases {
            let got = status_of(router, who, method, &uri, body).await;
            assert_eq!(got, want, "{method} {uri}");
        }
    }

    async fn verify_page_levels(router: &axum::Router, crew: &Crew) -> Uuid {
        let denied = send(router, &crew.viewer, "POST", PLAN_PAGES, new_plan()).await;
        assert_eq!(body(denied).await["error"]["code"], "docs_read_only");
        let admins = [
            actor(Uuid::now_v7(), &["admin"]),
            actor(Uuid::now_v7(), &["docs:admin"]),
        ];
        let mut cases: Vec<Case<'_>> = vec![(
            &crew.reader,
            "POST",
            PLAN_PAGES.to_owned(),
            new_plan(),
            StatusCode::FORBIDDEN,
        )];
        for who in [
            &crew.writer,
            &crew.editor,
            &crew.owner,
            &admins[0],
            &admins[1],
        ] {
            cases.push((
                who,
                "POST",
                PLAN_PAGES.to_owned(),
                new_plan(),
                StatusCode::CREATED,
            ));
        }
        expect_statuses(router, cases).await;
        let seed = PageSeed {
            space: "plans",
            title: "Kept",
            parent: None,
            markdown: "kept",
        };
        let page_id = id(&create_page(router, &crew.writer, seed).await);
        let page = format!("/api/v1/docs/pages/{page_id}");
        let save = json!({"title":"Kept","parent_id":null,"version":1,"format":"markdown","content":"changed"});
        let reader = &crew.reader;
        let forbidden = StatusCode::FORBIDDEN;
        expect_statuses(
            router,
            vec![
                (reader, "PUT", page.clone(), save.clone(), forbidden),
                (reader, "DELETE", page.clone(), Value::Null, forbidden),
                (
                    reader,
                    "POST",
                    format!("{page}/move"),
                    json!({"parent_id":null,"position":5}),
                    forbidden,
                ),
                (
                    reader,
                    "POST",
                    format!("{page}/revisions/1/restore"),
                    Value::Null,
                    forbidden,
                ),
                (
                    reader,
                    "PATCH",
                    "/api/v1/docs/spaces/plans".to_owned(),
                    json!({"name":"Mine","description":"","icon":null}),
                    forbidden,
                ),
                (reader, "GET", page.clone(), Value::Null, StatusCode::OK),
                (&crew.writer, "PUT", page.clone(), save, StatusCode::OK),
            ],
        )
        .await;
        let upload = send_multipart(router, reader, &format!("{page}/attachments")).await;
        assert_eq!(upload.status(), forbidden);
        page_id
    }

    async fn verify_template_levels(router: &axum::Router, crew: &Crew, page_id: Uuid) -> String {
        let (reader, writer, outsider) = (&crew.reader, &crew.writer, &crew.outsider);
        let seed = json!({"page_id":page_id,"title":"Plan template"});
        expect_statuses(
            router,
            vec![(
                reader,
                "POST",
                PLAN_TEMPLATES.to_owned(),
                seed.clone(),
                StatusCode::FORBIDDEN,
            )],
        )
        .await;
        let template = body(send(router, writer, "POST", PLAN_TEMPLATES, seed).await).await;
        let path = format!("/api/v1/docs/templates/{}", id(&template));
        let use_it = json!({"title":"From template","parent_id":null});
        let rename = json!({"title":"Renamed"});
        expect_statuses(
            router,
            vec![
                (
                    reader,
                    "POST",
                    format!("{path}/pages"),
                    use_it.clone(),
                    StatusCode::FORBIDDEN,
                ),
                (
                    writer,
                    "POST",
                    format!("{path}/pages"),
                    use_it,
                    StatusCode::CREATED,
                ),
                (
                    reader,
                    "PATCH",
                    path.clone(),
                    rename.clone(),
                    StatusCode::FORBIDDEN,
                ),
                (
                    outsider,
                    "PATCH",
                    path.clone(),
                    rename,
                    StatusCode::NOT_FOUND,
                ),
                (
                    writer,
                    "PATCH",
                    path.clone(),
                    json!({"title":"  "}),
                    StatusCode::BAD_REQUEST,
                ),
            ],
        )
        .await;
        let both = json!({"title":" Renamed ","description":"Use it for plans"});
        let renamed = body(send(router, writer, "PATCH", &path, both).await).await;
        assert_eq!(
            (&renamed["title"], &renamed["description"]),
            (&json!("Renamed"), &json!("Use it for plans"))
        );
        path
    }

    async fn verify_template_delete(router: &axum::Router, crew: &Crew, path: String) {
        let (reader, writer, outsider) = (&crew.reader, &crew.writer, &crew.outsider);
        let kept = body(
            send(
                router,
                writer,
                "PATCH",
                &path,
                json!({"description":"Only this"}),
            )
            .await,
        )
        .await;
        assert_eq!(
            (&kept["title"], &kept["description"]),
            (&json!("Renamed"), &json!("Only this"))
        );
        expect_statuses(
            router,
            vec![
                (
                    reader,
                    "DELETE",
                    path.clone(),
                    Value::Null,
                    StatusCode::FORBIDDEN,
                ),
                (
                    outsider,
                    "DELETE",
                    path.clone(),
                    Value::Null,
                    StatusCode::NOT_FOUND,
                ),
                (
                    writer,
                    "DELETE",
                    path.clone(),
                    Value::Null,
                    StatusCode::NO_CONTENT,
                ),
                (writer, "DELETE", path, Value::Null, StatusCode::NOT_FOUND),
            ],
        )
        .await;
        assert_eq!(items(get(router, writer, PLAN_TEMPLATES).await), json!([]));
    }

    async fn verify_access_changes(router: &axum::Router, crew: &Crew) {
        let reader_id = crew.reader_id;
        let promote = json!({"visibility":"members","members":[{"person_id":reader_id,"level":"write"}],"groups":["viewers"]});
        expect_statuses(
            router,
            vec![
                (
                    &crew.writer,
                    "PUT",
                    PLAN_ACCESS.to_owned(),
                    promote.clone(),
                    StatusCode::FORBIDDEN,
                ),
                (
                    &crew.owner,
                    "PUT",
                    PLAN_ACCESS.to_owned(),
                    promote,
                    StatusCode::OK,
                ),
                (
                    &crew.reader,
                    "POST",
                    PLAN_PAGES.to_owned(),
                    new_plan(),
                    StatusCode::CREATED,
                ),
                (
                    &crew.writer,
                    "GET",
                    PLAN_ACCESS.to_owned(),
                    Value::Null,
                    StatusCode::NOT_FOUND,
                ),
            ],
        )
        .await;
        let reed = json!({"id":reader_id,"email":"reed@example.org","name":"Reed Reader"});
        let access = get(router, &crew.owner, PLAN_ACCESS).await;
        let want = json!({"visibility":"members","members":[{"person_id":reader_id,"level":"write","person":reed}],"groups":[{"key":"viewers","level":"write"}]});
        assert_eq!(access, want);
        let admin = actor(Uuid::now_v7(), &["docs:admin"]);
        expect_statuses(
            router,
            vec![
                (
                    &admin,
                    "PUT",
                    PLAN_ACCESS.to_owned(),
                    json!({"visibility":"everyone"}),
                    StatusCode::OK,
                ),
                (
                    &crew.outsider,
                    "POST",
                    PLAN_PAGES.to_owned(),
                    new_plan(),
                    StatusCode::CREATED,
                ),
            ],
        )
        .await;
        let open = json!({"visibility":"everyone","members":[],"groups":[]});
        assert_eq!(get(router, &crew.outsider, PLAN_ACCESS).await, open);
    }

    #[tokio::test]
    async fn space_access_levels_let_members_read_or_write() {
        let Some((test_db, router)) = docs_db().await else {
            return;
        };
        let crew = plans_space(&router, &test_db).await;
        let page_id = verify_page_levels(&router, &crew).await;
        let template = verify_template_levels(&router, &crew, page_id).await;
        verify_template_delete(&router, &crew, template).await;
        verify_access_changes(&router, &crew).await;
        drop(router);
        test_db.close().await;
    }

    #[test]
    fn access_levels_read_their_words_and_default_to_write() {
        use crate::model::{AccessLevel, GroupWrite, MemberWrite, Visibility};

        assert_eq!(AccessLevel::parse("read"), AccessLevel::Read);
        assert_eq!(AccessLevel::parse("write"), AccessLevel::Write);
        assert_eq!(
            (AccessLevel::Read.as_str(), AccessLevel::Write.as_str()),
            ("read", "write")
        );
        assert_eq!(Visibility::parse("members"), Visibility::Members);
        assert_eq!(Visibility::parse("everyone"), Visibility::Everyone);
        let person = Uuid::now_v7();
        let member: MemberWrite = serde_json::from_value(json!(person)).unwrap();
        assert_eq!(member.parts(), (person, AccessLevel::Write));
        let member: MemberWrite =
            serde_json::from_value(json!({"person_id":person,"level":"read"})).unwrap();
        assert_eq!(member.parts(), (person, AccessLevel::Read));
        let group: GroupWrite = serde_json::from_value(json!("ops")).unwrap();
        assert_eq!(group.parts(), ("ops", AccessLevel::Write));
        let group: GroupWrite =
            serde_json::from_value(json!({"key":"ops","level":"read"})).unwrap();
        assert_eq!(group.parts(), ("ops", AccessLevel::Read));
    }
}
