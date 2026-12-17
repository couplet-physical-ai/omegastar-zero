#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Json;
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::extract::Path;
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
    const TEST_TEAM_ROOT_ID: Uuid = Uuid::from_u128(0x101);
    const TEST_DEPARTMENT_ROOT_ID: Uuid = Uuid::from_u128(0x102);
    const TEST_TEAM_ID: Uuid = Uuid::from_u128(0x103);
    const TEST_CREATED_TEAM_ID: Uuid = Uuid::from_u128(0x104);
    const TEST_CREATED_DEPARTMENT_ID: Uuid = Uuid::from_u128(0x105);
    const TEST_MEMBER_ID: Uuid = Uuid::from_u128(0x106);
    const TEST_CREATED_PERSON_ID: Uuid = Uuid::from_u128(0x107);
    const TEST_INACTIVE_ID: Uuid = Uuid::from_u128(0x108);
    static KC_ADD_MEMBER_CALLS: AtomicUsize = AtomicUsize::new(0);
    static KC_REMOVE_MEMBER_CALLS: AtomicUsize = AtomicUsize::new(0);
    static KC_DELETE_GROUP_CALLS: AtomicUsize = AtomicUsize::new(0);
    static KC_GRANT_ROLE_CALLS: AtomicUsize = AtomicUsize::new(0);
    static KC_DELETED_USERS: Mutex<Vec<Uuid>> = Mutex::new(Vec::new());
    /// The one person the fake identity provider says is an admin.
    const TEST_ADMIN_ID: Uuid = Uuid::from_u128(0x109);
    static LAST_USER_UPDATE: Mutex<Option<(Uuid, Value)>> = Mutex::new(None);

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
                .route("/kc/admin/realms/omz/users", post(kc_create_user))
                .route("/kc/admin/realms/omz/roles/{name}", route_get(kc_role))
                .route("/kc/admin/realms/omz/groups", route_get(kc_groups))
                .route(
                    "/kc/admin/realms/omz/groups/{parent_id}/children",
                    route_get(kc_group_children).post(kc_create_group),
                )
                .route(
                    "/kc/admin/realms/omz/groups/{group_id}",
                    delete(kc_delete_group),
                )
                .route(
                    "/kc/admin/realms/omz/groups/{group_id}/members",
                    route_get(kc_group_members),
                )
                .route(
                    "/kc/admin/realms/omz/users/{user_id}/groups/{group_id}",
                    delete(kc_remove_member).put(kc_add_member),
                )
                .route(
                    "/kc/admin/realms/omz/users/{id}",
                    route_get(kc_get_user)
                        .put(kc_update_user)
                        .delete(kc_delete_user),
                )
                .route(
                    "/kc/admin/realms/omz/users/{id}/role-mappings/realm/composite",
                    route_get(kc_effective_roles),
                )
                .route(
                    "/kc/admin/realms/omz/roles/{name}/users",
                    route_get(kc_role_users),
                )
                .route(
                    "/kc/admin/realms/omz/users/{id}/role-mappings/realm",
                    post(kc_grant_roles),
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
        Json(vec![json!({
            "id": TEST_TEAM_ID,
            "name": "Engineering",
            "path": "/teams/engineering",
            "parentId": TEST_TEAM_ROOT_ID,
        })])
    }

    async fn kc_groups() -> Json<Vec<Value>> {
        Json(vec![
            json!({
                "id": TEST_DEPARTMENT_ROOT_ID,
                "name": "departments",
                "path": "/departments",
                "parentId": null,
                "subGroupCount": 1,
            }),
            json!({
                "id": TEST_TEAM_ROOT_ID,
                "name": "teams",
                "path": "/teams",
                "parentId": null,
                "subGroupCount": 1,
            }),
        ])
    }

    async fn kc_group_children(Path(parent_id): Path<Uuid>) -> Json<Vec<Value>> {
        if parent_id == TEST_TEAM_ROOT_ID {
            Json(vec![
                json!({
                    "id": TEST_TEAM_ID,
                    "name": "Engineering",
                    "path": "/teams/engineering",
                    "parentId": TEST_TEAM_ROOT_ID,
                    "subGroupCount": 0,
                }),
                json!({
                    "id": TEST_CREATED_TEAM_ID,
                    "name": "Design",
                    "path": "/teams/design",
                    "parentId": TEST_TEAM_ROOT_ID,
                    "subGroupCount": 0,
                }),
            ])
        } else {
            Json(vec![
                json!({
                    "id": TEST_DEPARTMENT_ID,
                    "name": "Engineering",
                    "path": "/departments/engineering",
                    "parentId": TEST_DEPARTMENT_ROOT_ID,
                    "subGroupCount": 0,
                }),
                json!({
                    "id": TEST_CREATED_DEPARTMENT_ID,
                    "name": "Research",
                    "path": "/departments/research",
                    "parentId": TEST_DEPARTMENT_ROOT_ID,
                    "subGroupCount": 0,
                }),
            ])
        }
    }

    async fn kc_create_group(Path(parent_id): Path<Uuid>) -> Response {
        let id = if parent_id == TEST_TEAM_ROOT_ID {
            TEST_CREATED_TEAM_ID
        } else {
            TEST_CREATED_DEPARTMENT_ID
        };
        Response::builder()
            .status(StatusCode::CREATED)
            .header("location", format!("http://keycloak/groups/{id}"))
            .body(Body::empty())
            .unwrap()
    }

    async fn kc_delete_group() -> StatusCode {
        KC_DELETE_GROUP_CALLS.fetch_add(1, Ordering::Relaxed);
        StatusCode::NO_CONTENT
    }

    async fn kc_group_members() -> Json<Vec<Value>> {
        Json(vec![
            json!({
                "id": TEST_MEMBER_ID,
                "email": "alice@example.org",
                "firstName": "Alice",
                "lastName": "North",
                "enabled": true,
                "attributes": {},
            }),
            json!({
                "id": TEST_INACTIVE_ID,
                "email": "inactive@example.org",
                "firstName": "Inactive",
                "lastName": "Person",
                "enabled": false,
                "attributes": {},
            }),
        ])
    }

    async fn kc_add_member() -> StatusCode {
        KC_ADD_MEMBER_CALLS.fetch_add(1, Ordering::Relaxed);
        StatusCode::NO_CONTENT
    }

    async fn kc_remove_member() -> StatusCode {
        KC_REMOVE_MEMBER_CALLS.fetch_add(1, Ordering::Relaxed);
        StatusCode::NO_CONTENT
    }

    async fn kc_role(Path(name): Path<String>) -> Json<Value> {
        Json(json!({"id": format!("{name}-id"), "name": name}))
    }

    async fn kc_grant_roles() -> StatusCode {
        KC_GRANT_ROLE_CALLS.fetch_add(1, Ordering::Relaxed);
        StatusCode::NO_CONTENT
    }

    async fn kc_create_user() -> Response {
        Response::builder()
            .status(StatusCode::CREATED)
            .header(
                "location",
                format!("http://keycloak/users/{TEST_CREATED_PERSON_ID}"),
            )
            .body(Body::empty())
            .unwrap()
    }

    async fn kc_get_user(Path(id): Path<Uuid>) -> Json<Value> {
        Json(json!({
            "id": id,
            "email": "person@example.org",
            "firstName": "Morgan",
            "lastName": "South",
            "enabled": true,
            "attributes": {"photo_version": ["1"], "title": ["Engineer"]},
        }))
    }

    async fn kc_delete_user(Path(id): Path<Uuid>) -> StatusCode {
        KC_DELETED_USERS.lock().unwrap().push(id);
        StatusCode::NO_CONTENT
    }

    async fn kc_effective_roles(Path(id): Path<Uuid>) -> Json<Vec<Value>> {
        let mut roles = vec![json!({"id": "member-id", "name": "member"})];
        if id == TEST_ADMIN_ID {
            roles.push(json!({"id": "admin-id", "name": "admin"}));
        }
        Json(roles)
    }

    async fn kc_role_users() -> Json<Vec<Value>> {
        Json(vec![
            json!({"id": TEST_ADMIN_ID, "email": "admin@example.org", "enabled": true}),
        ])
    }

    async fn kc_update_user(Path(id): Path<Uuid>, Json(update): Json<Value>) -> StatusCode {
        *LAST_USER_UPDATE.lock().unwrap() = Some((id, update));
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
                joined: true,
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

    fn person_actor(id: Uuid) -> omz_core::Actor {
        omz_core::Actor::User {
            id,
            email: "morgan@example.org".to_owned(),
            roles: Vec::new(),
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

        fn json(method: &'static str, path: impl Into<String>, body: Body) -> Self {
            Self {
                method,
                path: path.into(),
                content_type: Some("application/json".to_owned()),
                if_none_match: None,
                body,
            }
        }

        fn patch_json(path: impl Into<String>, body: Body) -> Self {
            Self::json("PATCH", path, body)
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

    async fn send_json(
        router: &Router,
        actor: &omz_core::Actor,
        method: &'static str,
        path: &str,
        payload: Value,
    ) -> Response {
        send(
            router,
            actor,
            ApiRequest::json(method, path, Body::from(payload.to_string())),
        )
        .await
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

    async fn check_direct_reports(
        router: &Router,
        actor: &omz_core::Actor,
        manager_id: Uuid,
        report_id: Uuid,
    ) {
        let path = format!("/api/v1/people/{manager_id}/reports");
        let reports = json_body(get(router, actor, &path).await).await;
        assert_eq!(reports["next_cursor"], Value::Null);
        assert!(
            reports["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|report| report["id"] == report_id.to_string())
        );
    }

    async fn check_group_listing(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        check_group_categories(router, actor).await;
        check_team_members(router, actor, alice_id).await;
        check_team_filtered_people(router, actor, alice_id).await;
    }

    async fn check_group_categories(router: &Router, actor: &omz_core::Actor) {
        let teams = json_body(get(router, actor, "/api/v1/people/teams").await).await;
        assert_eq!(teams["next_cursor"], Value::Null);
        let teams = &teams["items"];
        assert_eq!(teams.as_array().unwrap().len(), 2);
        assert!(teams.as_array().unwrap().iter().any(|team| {
            team["id"] == TEST_TEAM_ID.to_string() && team["name"] == "Engineering"
        }));
        assert!(
            teams
                .as_array()
                .unwrap()
                .iter()
                .all(|team| team["id"] != TEST_DEPARTMENT_ID.to_string())
        );
        let departments = json_body(get(router, actor, "/api/v1/people/departments").await).await;
        assert_eq!(departments["next_cursor"], Value::Null);
        let departments = &departments["items"];
        assert_eq!(departments.as_array().unwrap().len(), 2);
        assert!(departments.as_array().unwrap().iter().any(|department| {
            department["id"] == TEST_DEPARTMENT_ID.to_string()
                && department["name"] == "Engineering"
        }));
        assert!(
            departments
                .as_array()
                .unwrap()
                .iter()
                .all(|department| department["id"] != TEST_TEAM_ID.to_string())
        );
    }

    async fn check_team_members(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        let path = format!("/api/v1/people/teams/{TEST_TEAM_ID}/members");
        let members = json_body(get(router, actor, &path).await).await;
        assert_eq!(members["items"].as_array().unwrap().len(), 1);
        assert_eq!(members["items"][0]["id"], alice_id.to_string());
        assert_eq!(members["next_cursor"], Value::Null);
    }

    async fn check_team_filtered_people(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        let path = format!("/api/v1/people?team_id={TEST_TEAM_ID}&active=true");
        let people = json_body(get(router, actor, &path).await).await;
        assert_eq!(people["items"].as_array().unwrap().len(), 1);
        assert_eq!(people["items"][0]["id"], alice_id.to_string());
        assert_eq!(people["items"][0]["team_ids"][0], TEST_TEAM_ID.to_string());
    }

    async fn check_team_crud(
        router: &Router,
        actor: &omz_core::Actor,
        alice_id: Uuid,
        morgan_id: Uuid,
    ) {
        check_team_member_changes(router, actor, morgan_id).await;
        check_team_validation(router, actor).await;
        check_team_create(router, actor, alice_id).await;
        check_team_update(router, actor, alice_id).await;
        check_team_delete(router, actor).await;
    }

    async fn check_team_member_changes(router: &Router, actor: &omz_core::Actor, person_id: Uuid) {
        let path = format!("/api/v1/people/teams/{TEST_TEAM_ID}/members/{person_id}");
        assert_eq!(
            send_json(router, actor, "PUT", &path, json!({}))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(KC_ADD_MEMBER_CALLS.load(Ordering::Relaxed), 1);
        assert_eq!(
            send_json(router, actor, "DELETE", &path, json!({}))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(KC_REMOVE_MEMBER_CALLS.load(Ordering::Relaxed), 1);
    }

    async fn check_team_validation(router: &Router, actor: &omz_core::Actor) {
        let invalid_lead = Uuid::now_v7();
        let lead_response = send_json(
            router,
            actor,
            "POST",
            "/api/v1/people/teams",
            json!({"name": "Invalid", "lead_id": invalid_lead}),
        )
        .await;
        assert_eq!(lead_response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(lead_response).await["error"]["fields"],
            json!({"lead_id": "This person does not exist"})
        );
        let long_description = "d".repeat(2001);
        let response = send_json(
            router,
            actor,
            "POST",
            "/api/v1/people/teams",
            json!({"name": "Invalid", "description": long_description}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    async fn check_team_create(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        let created = json_body(
            send_json(
                router,
                actor,
                "POST",
                "/api/v1/people/teams",
                json!({"name": "Design", "description": "Product design", "lead_id": alice_id}),
            )
            .await,
        )
        .await;
        assert_eq!(created["id"], TEST_CREATED_TEAM_ID.to_string());
        assert_eq!(created["description"], "Product design");
        let listed = json_body(get(router, actor, "/api/v1/people/teams").await).await;
        let group = find_group_json(&listed, TEST_CREATED_TEAM_ID);
        assert_eq!(group["description"], "Product design");
        assert_eq!(group["lead_id"], alice_id.to_string());
    }

    async fn check_team_update(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        let path = format!("/api/v1/people/teams/{TEST_TEAM_ID}");
        let updated = json_body(
            send_json(
                router,
                actor,
                "PATCH",
                &path,
                json!({"description": "Engineering team", "lead_id": alice_id}),
            )
            .await,
        )
        .await;
        assert_eq!(updated["description"], "Engineering team");
        let listed = json_body(get(router, actor, "/api/v1/people/teams").await).await;
        let group = find_group_json(&listed, TEST_TEAM_ID);
        assert_eq!(group["description"], "Engineering team");
        assert_eq!(group["lead_id"], alice_id.to_string());
    }

    async fn check_team_delete(router: &Router, actor: &omz_core::Actor) {
        let path = format!("/api/v1/people/teams/{TEST_CREATED_TEAM_ID}");
        assert_eq!(
            send_json(router, actor, "DELETE", &path, json!({}))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(KC_DELETE_GROUP_CALLS.load(Ordering::Relaxed), 1);
        let listed = json_body(get(router, actor, "/api/v1/people/teams").await).await;
        assert_eq!(
            find_group_json(&listed, TEST_CREATED_TEAM_ID)["description"],
            Value::Null
        );
    }

    fn find_group_json(groups: &Value, id: Uuid) -> &Value {
        groups["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| group["id"] == id.to_string())
            .unwrap()
    }

    async fn check_department_crud(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        check_department_create(router, actor).await;
        check_department_update(router, actor, alice_id).await;
        check_department_delete(router, actor).await;
    }

    async fn check_department_create(router: &Router, actor: &omz_core::Actor) {
        let created = json_body(
            send_json(
                router,
                actor,
                "POST",
                "/api/v1/people/departments",
                json!({"name": "Research", "description": "Applied research"}),
            )
            .await,
        )
        .await;
        assert_eq!(created["id"], TEST_CREATED_DEPARTMENT_ID.to_string());
        let listed = json_body(get(router, actor, "/api/v1/people/departments").await).await;
        assert_eq!(
            find_group_json(&listed, TEST_CREATED_DEPARTMENT_ID)["description"],
            "Applied research"
        );
    }

    async fn check_department_update(router: &Router, actor: &omz_core::Actor, alice_id: Uuid) {
        let path = format!("/api/v1/people/departments/{TEST_DEPARTMENT_ID}");
        let updated = json_body(
            send_json(
                router,
                actor,
                "PATCH",
                &path,
                json!({"description": "Engineering department", "lead_id": alice_id}),
            )
            .await,
        )
        .await;
        assert_eq!(updated["description"], "Engineering department");
        let listed = json_body(get(router, actor, "/api/v1/people/departments").await).await;
        let group = find_group_json(&listed, TEST_DEPARTMENT_ID);
        assert_eq!(group["description"], "Engineering department");
        assert_eq!(group["lead_id"], alice_id.to_string());
    }

    async fn check_department_delete(router: &Router, actor: &omz_core::Actor) {
        let path = format!("/api/v1/people/departments/{TEST_CREATED_DEPARTMENT_ID}");
        assert_eq!(
            send_json(router, actor, "DELETE", &path, json!({}))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(KC_DELETE_GROUP_CALLS.load(Ordering::Relaxed), 2);
        let listed = json_body(get(router, actor, "/api/v1/people/departments").await).await;
        assert_eq!(
            find_group_json(&listed, TEST_CREATED_DEPARTMENT_ID)["description"],
            Value::Null
        );
    }

    async fn check_group_crud(
        state: &AppState,
        router: &Router,
        actor: &omz_core::Actor,
        alice_id: Uuid,
        morgan_id: Uuid,
    ) {
        check_team_crud(router, actor, alice_id, morgan_id).await;
        check_department_crud(router, actor, alice_id).await;
        let audited: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log \
             WHERE action IN ('people.team_create', 'people.department_create')",
        )
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap();
        assert_eq!(audited, 2);
    }

    async fn check_invalid_provisioning_inputs(router: &Router, actor: &omz_core::Actor) {
        let missing_team = Uuid::from_u128(0x999);
        let cases = [
            (
                json!({"name": "No Team", "email": "no-team@example.org", "team_ids": [missing_team]}),
                "unknown_team",
                json!({"team_ids": "This team does not exist"}),
            ),
            (
                json!({"name": "Wrong Department", "email": "wrong-department@example.org", "department": "Design"}),
                "unknown_department",
                json!({"department": "This department does not exist"}),
            ),
            (
                json!({
                    "name": "Unknown Department",
                    "email": "unknown-department@example.org",
                    "department": "Engineering",
                    "department_id": Uuid::from_u128(0x998),
                }),
                "unknown_department",
                json!({"department_id": "This department does not exist"}),
            ),
            // A blank department is no department: the request gets as far as the missing team.
            (
                json!({
                    "name": "No Department",
                    "email": "no-department@example.org",
                    "department": "",
                    "team_ids": [missing_team],
                }),
                "unknown_team",
                json!({"team_ids": "This team does not exist"}),
            ),
            (
                json!({"name": "No Manager", "email": "no-manager@example.org", "manager_id": Uuid::from_u128(0x997)}),
                "unknown_manager",
                json!({"manager_id": "This person does not exist"}),
            ),
        ];
        for (body, code, fields) in cases {
            let response = send_json(router, actor, "POST", "/api/v1/people", body).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{code}");
            let error = json_body(response).await;
            assert_eq!(error["error"]["code"], code);
            assert_eq!(error["error"]["fields"], fields);
        }
    }

    async fn check_person_creation(
        state: &AppState,
        router: &Router,
        actor: &omz_core::Actor,
        manager_id: Uuid,
    ) {
        let response = send_json(
            router,
            actor,
            "POST",
            "/api/v1/people",
            json!({
                "name": "Taylor Example",
                "email": "Taylor@example.org",
                "password": "temporary-password",
                "roles": ["guest"],
                "department": "Engineering",
                "team_ids": [TEST_TEAM_ID],
                "manager_id": manager_id,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let created = json_body(response).await;
        assert_eq!(KC_GRANT_ROLE_CALLS.load(Ordering::Relaxed), 1);
        check_created_person_response(&created, manager_id);
        check_created_person_storage(state).await;
    }

    fn check_created_person_response(created: &Value, manager_id: Uuid) {
        assert_eq!(created["id"], TEST_CREATED_PERSON_ID.to_string());
        assert_eq!(created["email"], "taylor@example.org");
        assert_eq!(created["department_id"], TEST_DEPARTMENT_ID.to_string());
        assert_eq!(created["manager_id"], manager_id.to_string());
        assert_eq!(created["team_ids"][0], TEST_TEAM_ID.to_string());
        assert_eq!(created["provisioning_status"], "provisioning");
    }

    async fn check_created_person_storage(state: &AppState) {
        let stored = store::find_person(state.db().unwrap().pool(), TEST_CREATED_PERSON_ID)
            .await
            .unwrap();
        assert!(stored.active);
        assert_eq!(stored.provisioning_status, "provisioning");
        let created_events: i64 =
            sqlx::query_scalar("SELECT count(*) FROM omz.audit_log WHERE action = 'people.create'")
                .fetch_one(state.db().unwrap().pool())
                .await
                .unwrap();
        assert_eq!(created_events, 1);
    }

    async fn check_manager_validation(
        db: &Db,
        router: &Router,
        actor: &omz_core::Actor,
        person_id: Uuid,
    ) {
        assert_eq!(
            patch_person(router, actor, person_id, json!({"manager_id": person_id}))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let inactive_id = TEST_INACTIVE_ID;
        insert_person(db, inactive_id, "Inactive Manager", None).await;
        sqlx::query("UPDATE omz.people SET active = false WHERE id = $1")
            .bind(inactive_id)
            .execute(db.pool())
            .await
            .unwrap();
        let response =
            patch_person(router, actor, person_id, json!({"manager_id": inactive_id})).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let error = json_body(response).await;
        assert_eq!(error["error"]["code"], "inactive_manager");
        assert_eq!(
            error["error"]["fields"],
            json!({"manager_id": "Choose an active person as manager"})
        );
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

    async fn check_self_profile_patch(router: &Router, person_id: Uuid) {
        let actor = person_actor(person_id);
        let response = patch_person(
            router,
            &actor,
            person_id,
            json!({
                "name": "Morgan Revised",
                "title": "Staff Engineer",
                "pronouns": "they/them",
                "timezone": "UTC",
                "status_text": "In the lab",
                "status_emoji": ":gear:",
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["name"], "Morgan Revised");
        assert_eq!(person["title"], "Staff Engineer");
        assert_eq!(person["pronouns"], "they/them");
        assert_eq!(person["timezone"], "UTC");
        assert_eq!(person["status_text"], "In the lab");
        assert_eq!(person["status_emoji"], ":gear:");
        let (updated_id, keycloak_update) = LAST_USER_UPDATE.lock().unwrap().clone().unwrap();
        assert_eq!(updated_id, person_id);
        assert_eq!(keycloak_update["firstName"], "Morgan");
        assert_eq!(keycloak_update["lastName"], "Revised");
        assert_eq!(
            patch_person(router, &actor, person_id, json!({"department_id": null}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }

    async fn check_deactivation(
        state: &AppState,
        router: &Router,
        actor: &omz_core::Actor,
        person_id: Uuid,
    ) {
        let path = format!("/api/v1/people/{person_id}/deactivate");
        assert_eq!(
            send_json(router, actor, "POST", &path, json!({}))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        let person = store::find_person(state.db().unwrap().pool(), person_id)
            .await
            .unwrap();
        assert!(!person.active);
        let events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE action = 'people.deactivate'",
        )
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap();
        assert_eq!(events, 1);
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

        let remove_calls = KC_REMOVE_MEMBER_CALLS.load(Ordering::Relaxed);
        let response = patch_person(router, actor, person_id, json!({"department_id": null})).await;
        assert_eq!(response.status(), StatusCode::OK);
        let person = json_body(response).await;
        assert_eq!(person["department_id"], Value::Null);
        assert_eq!(
            KC_REMOVE_MEMBER_CALLS.load(Ordering::Relaxed),
            remove_calls + 1
        );
    }

    async fn check_org_chart(
        router: &Router,
        actor: &omz_core::Actor,
        alice_id: Uuid,
        alina_id: Uuid,
    ) {
        let response = get(router, actor, "/api/v1/people/org-chart").await;
        let chart = json_body(response).await;
        assert_eq!(chart["next_cursor"], Value::Null);
        let roots = chart["items"].as_array().unwrap();
        let alice = roots
            .iter()
            .find(|node| node["person"]["id"] == alice_id.to_string())
            .unwrap();
        assert!(
            alice["reports"]
                .as_array()
                .unwrap()
                .iter()
                .any(|report| { report["person"]["id"] == alina_id.to_string() })
        );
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
        let uploaded = json_body(response).await;
        let (updated_id, keycloak_update) = LAST_USER_UPDATE.lock().unwrap().take().unwrap();
        assert_eq!(updated_id, id);
        assert_eq!(
            keycloak_update["attributes"]["photo_version"],
            json!([uploaded["version"].to_string()])
        );
        assert_eq!(keycloak_update["attributes"]["title"], json!(["Engineer"]));
        uploaded
    }

    async fn delete_photo(state: &AppState, router: &Router, actor: &omz_core::Actor, id: Uuid) {
        let path = format!("/api/v1/people/{id}/photo");
        let response = send_json(router, actor, "DELETE", &path, json!({})).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let (updated_id, keycloak_update) = LAST_USER_UPDATE.lock().unwrap().take().unwrap();
        assert_eq!(updated_id, id);
        assert_eq!(
            keycloak_update["attributes"],
            json!({"title": ["Engineer"]})
        );
        let response = get(router, &admin_actor(), &path).await;
        assert_eq!(response.headers()[CONTENT_TYPE], "image/svg+xml");
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM omz.audit_log WHERE action = 'people.photo_delete'",
        )
        .fetch_one(state.db().unwrap().pool())
        .await
        .unwrap();
        assert_eq!(count, 1);
    }

    async fn check_photo_denied_for_another_person(
        router: &Router,
        actor_id: Uuid,
        person_id: Uuid,
    ) {
        let boundary = "people-photo-boundary";
        let payload = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"photo.png\"\r\nContent-Type: image/png\r\n\r\nimagebytes\r\n--{boundary}--\r\n"
        );
        let path = format!("/api/v1/people/{person_id}/photo");
        let response = post_photo(
            router,
            &person_actor(actor_id),
            &path,
            boundary,
            Body::from(payload),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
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
        assert_eq!(count, 2);
    }

    #[tokio::test]
    async fn public_api_search_paging_org_chart_and_photo_use_postgres_and_keycloak() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let fake = FakeKeycloak::start().await;
        let (state, router) = test_app(&test_db, &fake).await;
        let actor = admin_actor();
        let alice_id = TEST_MEMBER_ID;
        let alina_id = Uuid::now_v7();
        let morgan_id = Uuid::now_v7();
        insert_person(&test_db.db, alice_id, "Alice North", None).await;
        insert_person(&test_db.db, alina_id, "Alina West", Some(alice_id)).await;
        insert_person(&test_db.db, morgan_id, "Morgan South", None).await;
        assign_department(&test_db.db, morgan_id).await;
        check_manager_validation(&test_db.db, &router, &actor, alina_id).await;

        check_search_paging(&router, &actor, alice_id, alina_id).await;
        check_group_listing(&router, &actor, alice_id).await;
        check_group_crud(&state, &router, &actor, alice_id, morgan_id).await;
        check_invalid_provisioning_inputs(&router, &actor).await;
        check_person_creation(&state, &router, &actor, alice_id).await;

        check_org_chart(&router, &actor, alice_id, alina_id).await;
        check_direct_reports(&router, &actor, alice_id, alina_id).await;
        check_nullable_manager_patch(&router, &actor, alina_id, alice_id).await;
        check_nullable_department_patch(&router, &actor, morgan_id).await;

        let initials_etag = initials_etag(&router, &actor, morgan_id).await;
        check_photo_denied_for_another_person(&router, alice_id, morgan_id).await;
        let self_actor = person_actor(morgan_id);
        assert_eq!(
            upload_photo(&router, &self_actor, morgan_id).await["version"],
            1
        );
        assert_eq!(upload_photo(&router, &actor, morgan_id).await["version"], 2);
        let stored_etag = stored_photo_etag(&router, &actor, morgan_id).await;
        assert_ne!(stored_etag, initials_etag);
        check_cached_photo(&router, &actor, morgan_id, &stored_etag).await;
        check_photo_audit(&state).await;
        delete_photo(&state, &router, &self_actor, morgan_id).await;
        check_self_profile_patch(&router, morgan_id).await;
        check_deactivation(&state, &router, &actor, morgan_id).await;
        drop(router);
        drop(state);
        drop(fake);
        test_db.close().await;
    }

    async fn delete_status(
        router: &Router,
        actor: &omz_core::Actor,
        who: &str,
    ) -> (StatusCode, Value) {
        let response = send(
            router,
            actor,
            ApiRequest {
                method: "DELETE",
                path: format!("/api/v1/people/{who}"),
                content_type: None,
                if_none_match: None,
                body: Body::empty(),
            },
        )
        .await;
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn count(pool: &PgPool, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines, reason = "one deletion walked step by step")]
    async fn delete_refuses_self_and_the_last_admin_and_removes_what_is_theirs() {
        let Some(test_db) = TestDb::create().await else {
            return;
        };
        let fake = FakeKeycloak::start().await;
        let (state, router) = test_app(&test_db, &fake).await;
        let pool = state.db().unwrap().pool().clone();
        let leaver = Uuid::now_v7();
        let report = Uuid::now_v7();
        insert_person(&test_db.db, TEST_ADMIN_ID, "Ada Admin", None).await;
        insert_person(&test_db.db, leaver, "Lee Leaver", None).await;
        insert_person(&test_db.db, report, "Rae Report", Some(leaver)).await;
        assign_department(&test_db.db, leaver).await;
        sqlx::query("UPDATE omz.people_departments SET lead_id = $1")
            .bind(leaver)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO omz.people_teams (id, name, lead_id) VALUES ($1, 'Ops', $2)")
            .bind(TEST_CREATED_TEAM_ID)
            .bind(leaver)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO omz.people_emails (email, person_id) VALUES ('lee.second@example.org', $1)")
            .bind(leaver)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO omz.people_invites (id, person_id, token_hash, expires_at) \
             VALUES ($1, $2, '\\x01', now() + interval '1 day')",
        )
        .bind(Uuid::now_v7())
        .bind(leaver)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE omz.people SET photo = '\\x02', photo_content_type = 'image/png' WHERE id = $1",
        )
        .bind(leaver)
        .execute(&pool)
        .await
        .unwrap();

        let member = person_actor(leaver);
        assert_eq!(
            delete_status(&router, &member, &leaver.to_string()).await.0,
            StatusCode::FORBIDDEN
        );
        let own = omz_core::Actor::User {
            id: leaver,
            email: "lee@example.org".to_owned(),
            roles: vec!["admin".to_owned()],
        };
        let (status, answer) = delete_status(&router, &own, &leaver.to_string()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{answer}");
        assert_eq!(answer["error"]["code"], "self");

        let actor = admin_actor();
        let (status, answer) = delete_status(&router, &actor, &TEST_ADMIN_ID.to_string()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{answer}");
        assert_eq!(answer["error"]["code"], "last_admin");
        assert_eq!(
            count(
                &pool,
                "SELECT count(*) FROM omz.people WHERE id = $1",
                TEST_ADMIN_ID
            )
            .await,
            1
        );
        let unknown = Uuid::now_v7().to_string();
        assert_eq!(
            delete_status(&router, &actor, &unknown).await.0,
            StatusCode::NOT_FOUND
        );

        let (status, answer) = delete_status(&router, &actor, "LEE.SECOND@example.org").await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{answer}");
        assert!(KC_DELETED_USERS.lock().unwrap().contains(&leaver));
        assert!(!KC_DELETED_USERS.lock().unwrap().contains(&TEST_ADMIN_ID));
        for sql in [
            "SELECT count(*) FROM omz.people WHERE id = $1",
            "SELECT count(*) FROM omz.people_emails WHERE person_id = $1",
            "SELECT count(*) FROM omz.people_invites WHERE person_id = $1",
            "SELECT count(*) FROM omz.people WHERE manager_id = $1",
            "SELECT count(*) FROM omz.people_teams WHERE lead_id = $1",
            "SELECT count(*) FROM omz.people_departments WHERE lead_id = $1",
        ] {
            assert_eq!(count(&pool, sql, leaver).await, 0, "{sql}");
        }
        assert_eq!(
            count(
                &pool,
                "SELECT count(*) FROM omz.people WHERE id = $1",
                report
            )
            .await,
            1
        );
        let (action, target, data): (String, String, Value) = sqlx::query_as(
            "SELECT action, target, data FROM omz.audit_log WHERE action LIKE 'people.delete%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            (action.as_str(), target),
            ("people.delete", format!("person:{leaver}"))
        );
        assert_eq!(data, Value::Null);
        assert_eq!(
            delete_status(&router, &actor, &leaver.to_string()).await.0,
            StatusCode::NOT_FOUND
        );

        insert_person(&test_db.db, leaver, "Lee Again", None).await;
        sqlx::query("UPDATE omz.people SET active = false WHERE id = $1")
            .bind(TEST_ADMIN_ID)
            .execute(&pool)
            .await
            .unwrap();
        let (status, answer) = delete_status(&router, &actor, &TEST_ADMIN_ID.to_string()).await;
        assert_eq!(
            status,
            StatusCode::NO_CONTENT,
            "inactive admins can go: {answer}"
        );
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
