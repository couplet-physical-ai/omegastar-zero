#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;

    use axum::Json;
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::header::{CONTENT_TYPE, HeaderValue, IF_NONE_MATCH};
    use axum::http::{Request, StatusCode};
    use axum::response::Response;
    use axum::routing::{delete, get as route_get, post};
    use omz_core::auth::setup_authenticator;
    use omz_core::config::{Config, Secret, Service};
    use omz_core::{AppState, Db, run_migrations, settings};
    use omz_identity::kc::Keycloak;
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{Acquire, AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::store;

    const TEST_DEPARTMENT_ID: Uuid = Uuid::from_u128(0x100);

    struct FakeKeycloak {
        base_url: String,
        task: JoinHandle<()>,
    }

    impl FakeKeycloak {
        async fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let app = Router::new()
                .route(
                    "/kc/realms/master/protocol/openid-connect/token",
                    post(kc_token),
                )
                .route(
                    "/kc/admin/realms/omz/users/{id}/groups",
                    route_get(kc_user_groups),
                )
                .route("/kc/admin/realms/omz/groups", route_get(kc_groups))
                .route(
                    "/kc/admin/realms/omz/users/{user_id}/groups/{group_id}",
                    delete(kc_remove_member),
                );
            let task = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            Self {
                base_url: format!("http://{address}/kc"),
                task,
            }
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

    async fn kc_user_groups() -> Json<Vec<Value>> {
        Json(Vec::new())
    }

    async fn kc_groups() -> Json<Vec<Value>> {
        Json(vec![json!({
            "id": TEST_DEPARTMENT_ID,
            "name": "Engineering",
            "path": "/departments/engineering",
            "parentId": null,
            "subGroupCount": 0,
        })])
    }

    async fn kc_remove_member() -> StatusCode {
        StatusCode::NO_CONTENT
    }

    struct TestDb {
        admin: PgPool,
        name: String,
        url: String,
        db: Db,
    }

    impl TestDb {
        async fn create() -> Option<Self> {
            let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
                eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
                return None;
            };
            let admin = PgPool::connect(&base).await.unwrap();
            let name = format!("omz_people_{}", Uuid::now_v7().simple());
            sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
                .execute(&admin)
                .await
                .unwrap();
            let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
            url.set_path(&name);
            let url = url.to_string();
            let db = Db::connect(&url).await.unwrap();
            let migrator = crate::spec().migrator.unwrap();
            run_migrations(&db, &[&omz_core::MIGRATOR, migrator])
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

    async fn insert_person(db: &Db, id: Uuid, name: &str, manager_id: Option<Uuid>) {
        let mut connection = db.pool().acquire().await.unwrap();
        let mut tx = connection.begin().await.unwrap();
        let email = format!("{name}@example.org");
        store::insert(
            &mut tx,
            store::ProfileInsert {
                id,
                email: &email,
                name,
                title: Some("Engineer"),
                department_id: None,
                manager_id,
            },
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    async fn assign_department(db: &Db, person_id: Uuid) {
        sqlx::query("INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering')")
            .bind(TEST_DEPARTMENT_ID)
            .execute(db.pool())
            .await
            .unwrap();
        sqlx::query("UPDATE omz.people SET department_id = $2 WHERE id = $1")
            .bind(person_id)
            .bind(TEST_DEPARTMENT_ID)
            .execute(db.pool())
            .await
            .unwrap();
    }

    async fn test_app(test_db: &TestDb, fake: &FakeKeycloak) -> (AppState, Router) {
        let config = Config {
            keycloak: Service {
                url: Some(fake.base_url.clone()),
                admin_user: Some("test-admin".to_owned()),
                admin_password: Some(Secret::new("test-password")),
            },
            ..Config::default()
        };
        let state = AppState::new(config, vec![crate::spec()], setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&test_db.url).await.unwrap())
            .await
            .unwrap();
        let router = (crate::spec().routes)(state.clone());
        (state, router)
    }

    fn admin_actor() -> omz_core::Actor {
        omz_core::Actor::User {
            id: Uuid::now_v7(),
            email: "admin@example.org".to_owned(),
            roles: vec!["admin".to_owned()],
        }
    }

    struct ApiRequest {
        method: &'static str,
        path: String,
        content_type: Option<String>,
        if_none_match: Option<String>,
        body: Body,
    }

    impl ApiRequest {
        fn get(path: impl Into<String>) -> Self {
            Self {
                method: "GET",
                path: path.into(),
                content_type: None,
                if_none_match: None,
                body: Body::empty(),
            }
        }

        fn patch_json(path: impl Into<String>, body: Body) -> Self {
            Self {
                method: "PATCH",
                path: path.into(),
                content_type: Some("application/json".to_owned()),
                if_none_match: None,
                body,
            }
        }

        fn multipart(path: impl Into<String>, boundary: &str, body: Body) -> Self {
            Self {
                method: "POST",
                path: path.into(),
                content_type: Some(format!("multipart/form-data; boundary={boundary}")),
                if_none_match: None,
                body,
            }
        }

        fn if_none_match(mut self, etag: &str) -> Self {
            self.if_none_match = Some(etag.to_owned());
            self
        }
    }

    async fn send(router: &Router, actor: &omz_core::Actor, request: ApiRequest) -> Response {
        let ApiRequest {
            method,
            path,
            content_type,
            if_none_match,
            body,
        } = request;
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .body(body)
            .unwrap();
        request.extensions_mut().insert(actor.clone());
        if let Some(content_type) = content_type {
            request
                .headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_str(&content_type).unwrap());
        }
        if let Some(entity_tag) = if_none_match {
            request
                .headers_mut()
                .insert(IF_NONE_MATCH, HeaderValue::from_str(&entity_tag).unwrap());
        }
        router.clone().oneshot(request).await.unwrap()
    }

    async fn patch_person(
        router: &Router,
        actor: &omz_core::Actor,
        id: Uuid,
        payload: Value,
    ) -> Response {
        let path = format!("/api/v1/people/{id}");
        send(
            router,
            actor,
            ApiRequest::patch_json(path, Body::from(payload.to_string())),
        )
        .await
    }

    async fn get(router: &Router, actor: &omz_core::Actor, path: &str) -> Response {
        send(router, actor, ApiRequest::get(path)).await
    }

    async fn get_with_etag(
        router: &Router,
        actor: &omz_core::Actor,
        path: &str,
        etag: &str,
    ) -> Response {
        send(router, actor, ApiRequest::get(path).if_none_match(etag)).await
    }

    async fn post_photo(
        router: &Router,
        actor: &omz_core::Actor,
        path: &str,
        boundary: &str,
        body: Body,
    ) -> Response {
        send(router, actor, ApiRequest::multipart(path, boundary, body)).await
    }

    async fn json_body(response: Response) -> Value {
        let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    async fn check_search_paging(
        router: &Router,
        actor: &omz_core::Actor,
        alice_id: Uuid,
        alina_id: Uuid,
    ) {
        let first_response = get(router, actor, "/api/v1/people?q=ali&limit=1").await;
        assert_eq!(first_response.status(), StatusCode::OK);
        let first = json_body(first_response).await;
        let first_item = first["items"].as_array().unwrap().first().unwrap();
        let expected_first_id = alice_id.to_string();
        assert_eq!(first_item["id"].as_str(), Some(expected_first_id.as_str()));
        let cursor = first["next_cursor"].as_str().unwrap();
        let path = format!("/api/v1/people?q=ali&limit=1&cursor={cursor}");
        let second_response = get(router, actor, &path).await;
        let second = json_body(second_response).await;
        let second_item = second["items"].as_array().unwrap().first().unwrap();
        let expected_second_id = alina_id.to_string();
        assert_eq!(
            second_item["id"].as_str(),
            Some(expected_second_id.as_str())
        );
        assert_eq!(second["next_cursor"], Value::Null);
    }

    async fn check_nullable_manager_patch(
        router: &Router,
        actor: &omz_core::Actor,
        person_id: Uuid,
        manager_id: Uuid,
    ) {
        let response = patch_person(router, actor, person_id, json!({"phone": "555-0100"})).await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["manager_id"], manager_id.to_string());

        let response = patch_person(router, actor, person_id, json!({"manager_id": null})).await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["manager_id"], Value::Null);
    }

    async fn check_nullable_department_patch(
        router: &Router,
        actor: &omz_core::Actor,
        person_id: Uuid,
    ) {
        let response = patch_person(router, actor, person_id, json!({"phone": "555-0101"})).await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["department_id"], TEST_DEPARTMENT_ID.to_string());

        let response = patch_person(router, actor, person_id, json!({"department_id": null})).await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["department_id"], Value::Null);
    }

    async fn check_org_chart(
        router: &Router,
        actor: &omz_core::Actor,
        alice_id: Uuid,
        alina_id: Uuid,
    ) {
        let response = get(router, actor, "/api/v1/people/org-chart").await;
        let chart = json_body(response).await;
        let roots = chart.as_array().unwrap();
        let alice = roots
            .iter()
            .find(|node| node["person"]["id"] == alice_id.to_string())
            .unwrap();
        assert_eq!(alice["reports"][0]["person"]["id"], alina_id.to_string());
    }

    async fn initials_etag(router: &Router, actor: &omz_core::Actor, id: Uuid) -> String {
        let path = format!("/api/v1/people/{id}/photo");
        let response = get(router, actor, &path).await;
        assert_eq!(response.status(), StatusCode::OK);
        let etag = response
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("MS"));
        etag
    }

    async fn upload_photo(router: &Router, actor: &omz_core::Actor, id: Uuid) -> Value {
        let boundary = "people-photo-boundary";
        let payload = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"photo.png\"\r\nContent-Type: image/png\r\n\r\nimagebytes\r\n--{boundary}--\r\n"
        );
        let path = format!("/api/v1/people/{id}/photo");
        let response = post_photo(router, actor, &path, boundary, Body::from(payload)).await;
        assert_eq!(response.status(), StatusCode::OK);
        json_body(response).await
    }

    async fn stored_photo_etag(router: &Router, actor: &omz_core::Actor, id: Uuid) -> String {
        let path = format!("/api/v1/people/{id}/photo");
        let response = get(router, actor, &path).await;
        assert_eq!(response.headers().get(CONTENT_TYPE).unwrap(), "image/png");
        let etag = response
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(body.as_ref(), b"imagebytes");
        etag
    }

    async fn check_cached_photo(router: &Router, actor: &omz_core::Actor, id: Uuid, etag: &str) {
        let path = format!("/api/v1/people/{id}/photo");
        let response = get_with_etag(router, actor, &path, etag).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    }

    async fn check_photo_audit(state: &AppState) {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE action = 'people.photo_upload'",
        )
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn public_api_search_paging_org_chart_and_photo_use_postgres_and_keycloak() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let fake = FakeKeycloak::start().await;
        let (state, router) = test_app(&test_db, &fake).await;
        let actor = admin_actor();
        let alice_id = Uuid::now_v7();
        let alina_id = Uuid::now_v7();
        let morgan_id = Uuid::now_v7();
        insert_person(&test_db.db, alice_id, "Alice North", None).await;
        insert_person(&test_db.db, alina_id, "Alina West", Some(alice_id)).await;
        insert_person(&test_db.db, morgan_id, "Morgan South", None).await;
        assign_department(&test_db.db, morgan_id).await;

        check_search_paging(&router, &actor, alice_id, alina_id).await;

        check_org_chart(&router, &actor, alice_id, alina_id).await;
        check_nullable_manager_patch(&router, &actor, alina_id, alice_id).await;
        check_nullable_department_patch(&router, &actor, morgan_id).await;

        let initials_etag = initials_etag(&router, &actor, morgan_id).await;

        assert_eq!(upload_photo(&router, &actor, morgan_id).await["version"], 1);
        let stored_etag = stored_photo_etag(&router, &actor, morgan_id).await;
        assert_ne!(stored_etag, initials_etag);
        check_cached_photo(&router, &actor, morgan_id, &stored_etag).await;
        check_photo_audit(&state).await;
        drop(router);
        drop(state);
        drop(fake);
        test_db.close().await;
    }

    #[tokio::test]
    async fn live_keycloak_dev_realm_is_readable_when_configured() {
        let (Ok(url), Ok(user), Ok(password)) = (
            env::var("OMZ_LIVE_KEYCLOAK_URL"),
            env::var("OMZ_LIVE_KEYCLOAK_ADMIN_USER"),
            env::var("OMZ_LIVE_KEYCLOAK_ADMIN_PASSWORD"),
        ) else {
            eprintln!("skipped: OMZ_LIVE_KEYCLOAK_* is not set");
            return;
        };
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let config = Config {
            keycloak: Service {
                url: Some(url),
                admin_user: Some(user),
                admin_password: Some(Secret::new(password)),
            },
            ..Config::default()
        };
        let state = AppState::new(config, vec![crate::spec()], setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&test_db.url).await.unwrap())
            .await
            .unwrap();
        settings::set(
            state.db().unwrap().pool(),
            "access.realm",
            &"dev-people-srv",
        )
        .await
        .unwrap();
        let keycloak = Keycloak::new(&state).await.unwrap();
        let users = keycloak.list_users(None, 0, 1).await.unwrap();
        assert!(users.len() <= 1);
        drop(keycloak);
        drop(state);
        test_db.close().await;
    }
}
