//! Every People route is agent-operable: it has an operation id, which gives it an MCP tool on `/mcp`
//! and a command in `omzero`, and every operation id is served by the router.

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode};
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};
    use tower::ServiceExt;

    use crate::spec;

    const METHODS: [&str; 5] = ["get", "put", "post", "delete", "patch"];

    /// The invite and email operations of v0.2.2 and the delete of v0.2.3, with the command that runs each.
    const ADDED: &[(&str, &str, &str, &str)] = &[
        (
            "POST",
            "/api/v1/people/{id}/invite",
            "people.invite",
            "omzero people invite <id>",
        ),
        (
            "DELETE",
            "/api/v1/people/{id}/invite",
            "people.invite_revoke",
            "omzero people invite revoke <id>",
        ),
        (
            "POST",
            "/api/v1/people/invites/open",
            "people.invite_open",
            "omzero people invite open",
        ),
        (
            "POST",
            "/api/v1/people/invites/accept",
            "people.invite_accept",
            "omzero people invite accept",
        ),
        (
            "GET",
            "/api/v1/people/{id}/emails",
            "people.emails",
            "omzero people emails <id>",
        ),
        (
            "POST",
            "/api/v1/people/{id}/emails",
            "people.email_add",
            "omzero people email add <id>",
        ),
        (
            "DELETE",
            "/api/v1/people/{id}/emails/{email}",
            "people.email_remove",
            "omzero people email remove <id> <email>",
        ),
        (
            "POST",
            "/api/v1/people/{id}/emails/{email}/primary",
            "people.email_primary",
            "omzero people email primary <id> <email>",
        ),
        (
            "DELETE",
            "/api/v1/people/{id}",
            "people.delete",
            "omzero people delete <id>",
        ),
    ];

    fn operations() -> Vec<(String, String, String)> {
        let doc = serde_json::to_value((spec().openapi)()).unwrap();
        let mut found = Vec::new();
        for (path, item) in doc["paths"].as_object().unwrap() {
            for method in METHODS {
                if let Some(id) = item.get(method).and_then(|op| op["operationId"].as_str()) {
                    found.push((method.to_ascii_uppercase(), path.clone(), id.to_owned()));
                }
            }
        }
        found
    }

    fn normalize(text: &str) -> String {
        text.replace(['_', '-'], ".").to_ascii_lowercase()
    }

    /// The operation `omzero` runs for `words`: the longest leading run that names an operation id.
    fn find<'a>(ids: &'a [String], words: &[&str]) -> Option<&'a str> {
        (1..=words.len()).rev().find_map(|n| {
            let name = normalize(&words.get(..n)?.join("."));
            ids.iter()
                .find(|id| normalize(id) == name)
                .map(String::as_str)
        })
    }

    #[test]
    fn invites_and_emails_are_operations_with_commands() {
        let ops = operations();
        let ids: Vec<String> = ops.iter().map(|(_, _, id)| id.clone()).collect();
        for (method, path, id, command) in ADDED {
            assert!(
                ops.iter()
                    .any(|(m, p, i)| m == method && p == path && i == id),
                "{method} {path} is not {id}"
            );
            let words: Vec<&str> = command.split_whitespace().skip(1).collect();
            assert_eq!(find(&ids, &words), Some(*id), "{command}");
        }
    }

    fn filled(path: &str) -> String {
        path.replace("{id}", "00000000-0000-7000-8000-000000000000")
            .replace("{team_id}", "00000000-0000-7000-8000-000000000001")
            .replace("{person_id}", "00000000-0000-7000-8000-000000000002")
            .replace("{email}", "lin@example.com")
    }

    async fn routed(router: &Router, method: &str, path: &str) -> bool {
        let request = Request::builder()
            .method(Method::from_bytes(method.as_bytes()).unwrap())
            .uri(filled(path))
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        let code = response.status();
        let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        !matches!(code, StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED) || !body.is_empty()
    }

    #[tokio::test]
    async fn the_router_serves_every_operation_and_nothing_undocumented() {
        let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
        let router = (spec().routes)(state);
        let ops = operations();
        let documented: BTreeSet<(String, String)> =
            ops.iter().map(|(m, p, _)| (m.clone(), p.clone())).collect();
        let paths: BTreeSet<&String> = ops.iter().map(|(_, p, _)| p).collect();
        for path in paths {
            for method in METHODS {
                let method = method.to_ascii_uppercase();
                let served = routed(&router, &method, path).await;
                let named = documented.contains(&(method.clone(), path.clone()));
                assert_eq!(
                    served, named,
                    "{method} {path}: served {served}, documented {named}"
                );
            }
        }
    }
}
