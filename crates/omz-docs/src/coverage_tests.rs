//! Every Docs route is agent-operable: it has an operation id, which gives it an MCP tool on `/mcp`
//! and a command in `omzero`, and the operation table below is the whole Docs API.

use std::collections::{BTreeMap, BTreeSet};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode};
use omz_core::auth::setup_authenticator;
use omz_core::{AppState, Config};
use serde_json::Value;
use tower::ServiceExt;

use super::spec;

const BASE: &str = "/api/v1/docs";

/// Method, path under [`BASE`], operation id.
const TABLE: &[(&str, &str, &str)] = &[
    ("GET", "/me", "docs.me_get"),
    ("GET", "/spaces", "docs.spaces_list"),
    ("POST", "/spaces", "docs.space_create"),
    ("GET", "/spaces/{key}", "docs.space_get"),
    ("PATCH", "/spaces/{key}", "docs.space_update"),
    ("DELETE", "/spaces/{key}", "docs.space_delete"),
    ("POST", "/spaces/{key}/restore", "docs.space_restore"),
    ("GET", "/spaces/{key}/tree", "docs.page_list"),
    ("PUT", "/spaces/{key}/star", "docs.space_star"),
    ("DELETE", "/spaces/{key}/star", "docs.space_unstar"),
    ("PUT", "/pages/{id}/star", "docs.favorite_add"),
    ("DELETE", "/pages/{id}/star", "docs.favorite_remove"),
    ("GET", "/starred", "docs.favorites_list"),
    ("GET", "/recent", "docs.recent_list"),
    ("GET", "/pages/{id}", "docs.page_get"),
    ("GET", "/pages/{id}/children", "docs.page_children"),
    ("GET", "/pages/{id}/descendants", "docs.page_descendants"),
    ("GET", "/pages/{id}/ancestors", "docs.page_ancestors"),
    ("GET", "/pages/{id}/backlinks", "docs.page_backlinks"),
    ("GET", "/pages/{id}/export", "docs.page_export"),
    ("GET", "/pages/{id}/state", "docs.page_state"),
    ("POST", "/pages", "docs.page_create"),
    ("PATCH", "/pages/{id}", "docs.page_update"),
    ("PUT", "/pages/{id}/content", "docs.page_content_put"),
    ("POST", "/pages/{id}/ops", "docs.page_ops"),
    ("POST", "/pages/{id}/move", "docs.page_move"),
    ("POST", "/pages/{id}/copy", "docs.page_copy"),
    ("DELETE", "/pages/{id}", "docs.page_trash"),
    ("POST", "/pages/{id}/restore", "docs.trash_restore"),
    ("DELETE", "/pages/{id}/forever", "docs.trash_purge"),
    ("GET", "/trash", "docs.trash_list"),
    ("GET", "/spaces/{key}/access", "docs.space_access_get"),
    ("PUT", "/spaces/{key}/access", "docs.space_access_update"),
    ("GET", "/pages/{id}/access", "docs.page_access_get"),
    ("PUT", "/pages/{id}/access", "docs.page_access_update"),
    ("GET", "/principals", "docs.principals_list"),
    (
        "POST",
        "/pages/{id}/access-requests",
        "docs.access_request_create",
    ),
    (
        "DELETE",
        "/pages/{id}/access-requests",
        "docs.access_request_withdraw",
    ),
    ("GET", "/access-requests", "docs.access_requests_list"),
    (
        "POST",
        "/access-requests/{id}/grant",
        "docs.access_request_grant",
    ),
    (
        "POST",
        "/access-requests/{id}/deny",
        "docs.access_request_deny",
    ),
    ("GET", "/pages/{id}/comments", "docs.comments_list"),
    ("POST", "/pages/{id}/comments", "docs.comment_create"),
    ("PATCH", "/comments/{id}", "docs.comment_update"),
    ("DELETE", "/comments/{id}", "docs.comment_delete"),
    ("POST", "/comments/{id}/resolve", "docs.comment_resolve"),
    ("POST", "/comments/{id}/reopen", "docs.comment_reopen"),
    ("PUT", "/reactions", "docs.reaction_add"),
    ("DELETE", "/reactions", "docs.reaction_remove"),
    ("GET", "/pages/{id}/versions", "docs.revisions_list"),
    ("POST", "/pages/{id}/versions", "docs.revision_create"),
    (
        "DELETE",
        "/pages/{id}/versions/{n}/label",
        "docs.revision_unname",
    ),
    ("GET", "/pages/{id}/versions/{n}", "docs.revision_get"),
    ("GET", "/pages/{id}/versions/{n}/diff", "docs.revision_diff"),
    (
        "POST",
        "/pages/{id}/versions/{n}/restore",
        "docs.revision_restore",
    ),
    ("GET", "/search", "docs.search"),
    ("GET", "/search/quick", "docs.quick_find"),
    ("GET", "/resolve", "docs.resolve"),
    ("GET", "/labels", "docs.labels_list"),
    ("GET", "/labels/{name}/pages", "docs.label_pages"),
    ("POST", "/pages/{id}/labels", "docs.page_labels_add"),
    ("PUT", "/pages/{id}/labels", "docs.page_labels_set"),
    (
        "DELETE",
        "/pages/{id}/labels/{name}",
        "docs.page_label_remove",
    ),
    ("PUT", "/pages/{id}/watch", "docs.page_watch"),
    ("DELETE", "/pages/{id}/watch", "docs.page_unwatch"),
    ("PUT", "/spaces/{key}/watch", "docs.space_watch"),
    ("DELETE", "/spaces/{key}/watch", "docs.space_unwatch"),
    ("GET", "/pages/{id}/attachments", "docs.attachments_list"),
    ("POST", "/pages/{id}/attachments", "docs.attachment_upload"),
    ("GET", "/attachments/{id}/content", "docs.attachment_get"),
    ("DELETE", "/attachments/{id}", "docs.attachment_delete"),
    ("GET", "/pages/{id}/files/{blob_id}", "docs.file_get"),
    ("GET", "/templates", "docs.templates_list"),
    ("POST", "/templates", "docs.template_create"),
    ("GET", "/templates/{id}", "docs.template_get"),
    ("PATCH", "/templates/{id}", "docs.template_update"),
    ("DELETE", "/templates/{id}", "docs.template_delete"),
    ("POST", "/templates/{id}/use", "docs.template_use"),
    ("GET", "/unfurl", "docs.unfurl"),
    ("POST", "/unfurl/batch", "docs.unfurl_batch"),
    ("POST", "/unfurl/sign", "docs.unfurl_sign"),
    ("GET", "/unfurl/image", "docs.unfurl_image"),
    ("GET", "/events", "docs.events"),
    ("GET", "/admin/health", "docs.health"),
];

/// Routes served on purpose without an operation id, so neither MCP nor the CLI sees them.
/// They are the live WebSocket, the quick-find alias, the v0.1 attachment links and the `PUT` that answers 405.
const NOT_TOOLS: &[(&str, &str)] = &[
    ("GET", "/pages/{id}/live"),
    ("GET", "/quick"),
    ("GET", "/attachments/{id}"),
    ("PUT", "/pages/{id}"),
];

/// The `POST`s that only read, flagged `x-omz-read-only`.
const READ_ONLY_POSTS: &[&str] = &["docs.unfurl_batch", "docs.unfurl_sign"];

/// `POST` and `PUT` operations that overwrite or delete, so MCP clients ask before running them.
const DESTRUCTIVE: &[&str] = &[
    "docs.page_content_put",
    "docs.page_ops",
    "docs.revision_restore",
    "docs.page_access_update",
    "docs.space_access_update",
    "docs.page_labels_set",
    "docs.space_delete",
    "docs.trash_purge",
];

const METHODS: [&str; 5] = ["get", "put", "post", "delete", "patch"];

#[derive(Debug, Clone)]
struct Op {
    method: String,
    path: String,
    summary: String,
    description: String,
    tags: Vec<String>,
    path_params: BTreeSet<String>,
    destructive: bool,
    read_only: bool,
}

fn document() -> Value {
    serde_json::to_value((spec().openapi)()).unwrap()
}

/// The operations the way omz-mcp and the CLI read them: every method with an `operationId`.
fn operations(doc: &Value) -> BTreeMap<String, Op> {
    let mut found = BTreeMap::new();
    let paths = doc["paths"].as_object().unwrap();
    for (path, item) in paths {
        for method in METHODS {
            let Some(op) = item.get(method) else { continue };
            let Some(id) = op.get("operationId").and_then(Value::as_str) else {
                continue;
            };
            let text = |key: &str| op[key].as_str().unwrap_or_default().to_owned();
            let params = item["parameters"]
                .as_array()
                .into_iter()
                .chain(op["parameters"].as_array())
                .flatten()
                .filter(|p| p["in"] == "path")
                .filter_map(|p| p["name"].as_str().map(str::to_owned))
                .collect();
            let previous = found.insert(
                id.to_owned(),
                Op {
                    method: method.to_ascii_uppercase(),
                    path: path.clone(),
                    summary: text("summary"),
                    description: text("description"),
                    tags: op["tags"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|t| t.as_str().map(str::to_owned))
                        .collect(),
                    path_params: params,
                    destructive: op["x-omz-destructive"] == true,
                    read_only: op["x-omz-read-only"] == true,
                },
            );
            assert!(previous.is_none(), "{id} is used twice");
        }
    }
    found
}

fn template_params(path: &str) -> BTreeSet<String> {
    path.split('/')
        .filter_map(|seg| seg.strip_prefix('{')?.strip_suffix('}'))
        .map(str::to_owned)
        .collect()
}

/// The MCP tool name omz-mcp gives an operation.
fn tool_name(id: &str) -> String {
    id.replace('.', "_")
}

/// The command words `omzero` prints for an operation.
fn command_words(id: &str) -> Vec<String> {
    id.replace(['.', '_'], " ")
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

fn normalize(text: &str) -> String {
    text.replace(['_', '-'], ".").to_ascii_lowercase()
}

/// The operation `omzero` runs for `words`: the longest leading run that names an operation id.
fn find<'a>(ids: &'a [String], words: &[String]) -> Option<(&'a str, usize)> {
    (1..=words.len()).rev().find_map(|n| {
        let name = normalize(&words.get(..n)?.join("."));
        ids.iter()
            .find(|id| normalize(id) == name)
            .map(|id| (id.as_str(), n))
    })
}

#[test]
fn the_operations_are_exactly_the_table() {
    let ops = operations(&document());
    let listed: BTreeSet<(String, String, String)> = TABLE
        .iter()
        .map(|(m, p, id)| ((*m).to_owned(), format!("{BASE}{p}"), (*id).to_owned()))
        .collect();
    let served: BTreeSet<(String, String, String)> = ops
        .iter()
        .map(|(id, op)| (op.method.clone(), op.path.clone(), id.clone()))
        .collect();
    let missing: Vec<_> = listed.difference(&served).collect();
    let extra: Vec<_> = served.difference(&listed).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "missing {missing:?}, not in the table {extra:?}"
    );
    assert_eq!(TABLE.len(), 84);
}

#[test]
fn every_operation_explains_itself_to_an_agent() {
    for (id, op) in operations(&document()) {
        assert!(!op.summary.trim().is_empty(), "{id}: no summary");
        assert!(
            op.description.chars().count() >= 80,
            "{id}: description under 80 characters: {}",
            op.description
        );
        assert_eq!(op.tags, ["docs"], "{id}");
        assert_eq!(
            op.path_params,
            template_params(&op.path),
            "{id}: path parameters must match {}",
            op.path
        );
    }
}

#[test]
fn every_operation_has_a_valid_unique_mcp_tool() {
    let ops = operations(&document());
    let mut tools = BTreeSet::new();
    for id in ops.keys() {
        let tool = tool_name(id);
        assert!(tool.starts_with("docs_"), "{tool}");
        assert!(
            (1..=64).contains(&tool.len())
                && tool
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
            "{tool} is not a valid MCP tool name"
        );
        assert!(tools.insert(tool.clone()), "{tool} twice");
    }
    assert_eq!(tools.len(), TABLE.len());
}

#[test]
fn every_operation_has_a_cli_command_that_finds_it() {
    let ops = operations(&document());
    let ids: Vec<String> = ops.keys().cloned().collect();
    for (id, op) in &ops {
        let mut words = command_words(id);
        let fixed = words.len();
        words.extend(op.path_params.iter().map(|p| format!("<{p}>")));
        assert_eq!(find(&ids, &words), Some((id.as_str(), fixed)), "{id}");
        let dashed: Vec<String> = [
            "docs".to_owned(),
            id.trim_start_matches("docs.").replace('_', "-"),
        ]
        .to_vec();
        assert_eq!(find(&ids, &dashed), Some((id.as_str(), 2)), "{id} dashed");
    }
}

#[test]
fn mcp_hints_follow_the_method_and_the_destructive_list() {
    let ops = operations(&document());
    for (id, op) in &ops {
        assert_eq!(
            op.read_only,
            READ_ONLY_POSTS.contains(&id.as_str()),
            "{id}: x-omz-read-only"
        );
        assert_eq!(
            op.destructive,
            DESTRUCTIVE.contains(&id.as_str()),
            "{id}: x-omz-destructive"
        );
    }
    for id in DESTRUCTIVE {
        let op = ops.get(*id).unwrap_or_else(|| panic!("{id} missing"));
        assert_ne!(op.method, "GET", "{id}");
    }
}

fn filled(path: &str) -> String {
    path.split('/')
        .map(|seg| match seg {
            "{id}" | "{blob_id}" => "00000000-0000-7000-8000-000000000000",
            "{n}" => "1",
            "{key}" => "ENG",
            "{name}" => "release",
            other => other,
        })
        .collect::<Vec<_>>()
        .join("/")
}

async fn status(router: &Router, method: &str, path: &str) -> (StatusCode, Vec<u8>) {
    let request = Request::builder()
        .method(Method::from_bytes(method.as_bytes()).unwrap())
        .uri(filled(path))
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let code = response.status();
    let body = to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap()
        .to_vec();
    (code, body)
}

/// A route the router does not have answers 404 or 405 with an empty body; a handler that refuses
/// says why in its body.
fn routed(code: StatusCode, body: &[u8]) -> bool {
    !matches!(code, StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED) || !body.is_empty()
}

#[tokio::test]
async fn the_router_serves_every_operation_and_nothing_undocumented() {
    let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
    let router = (spec().routes)(state);
    let ops = operations(&document());
    let documented: BTreeSet<(String, String)> = ops
        .values()
        .map(|op| (op.method.clone(), op.path.clone()))
        .collect();
    let exempt: BTreeSet<(String, String)> = NOT_TOOLS
        .iter()
        .map(|(m, p)| ((*m).to_owned(), format!("{BASE}{p}")))
        .collect();
    let paths: BTreeSet<String> = documented
        .iter()
        .chain(&exempt)
        .map(|(_, p)| p.clone())
        .collect();
    for path in &paths {
        for method in METHODS {
            let method = method.to_ascii_uppercase();
            let key = (method.clone(), path.clone());
            let (code, body) = status(&router, &method, path).await;
            if documented.contains(&key) {
                assert!(
                    routed(code, &body),
                    "{method} {path} has an operation id but no route: {code}"
                );
            } else if exempt.contains(&key) {
                assert!(
                    routed(code, &body),
                    "{method} {path} should still be served: {code}"
                );
            } else {
                assert!(
                    !routed(code, &body),
                    "{method} {path} is served without an operation id, so agents cannot reach it: {code}"
                );
            }
        }
    }
}

#[tokio::test]
async fn a_raw_put_on_a_page_points_at_the_content_operation() {
    let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
    let router = (spec().routes)(state);
    let (code, body) = status(&router, "PUT", &format!("{BASE}/pages/{{id}}")).await;
    assert_eq!(code, StatusCode::METHOD_NOT_ALLOWED);
    assert!(String::from_utf8_lossy(&body).contains("docs.page_content_put"));
}

const MCP_DOC: &str = include_str!("../../../docs/agents/mcp.md");
const CLI_DOC: &str = include_str!("../../../docs/agents/cli.md");

#[test]
fn the_mcp_page_lists_every_operation_tool_and_command() {
    for (id, op) in operations(&document()) {
        let row = MCP_DOC
            .lines()
            .find(|line| line.starts_with('|') && line.contains(&format!("`{id}`")))
            .unwrap_or_else(|| panic!("{id} has no row in docs/agents/mcp.md"));
        assert!(
            row.contains(&format!("`{}`", tool_name(&id))),
            "{id}: tool in {row}"
        );
        let command = format!("omzero {}", command_words(&id).join(" "));
        assert!(row.contains(&command), "{id}: `{command}` in {row}");
        let short = op.path.trim_start_matches(BASE);
        assert!(
            row.contains(&format!("{} `{short}`", op.method)),
            "{id}: route in {row}"
        );
    }
}

/// Words of a `omzero docs …` line, without the quoted body or the trailing comment.
fn example_words(line: &str) -> Vec<String> {
    let line = line.split("  #").next().unwrap_or_default();
    line.split_whitespace()
        .skip(1)
        .take_while(|w| !w.starts_with("--") && !w.starts_with('\''))
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_cli_examples_name_real_operations() {
    let ids: Vec<String> = operations(&document()).into_keys().collect();
    let examples: Vec<&str> = CLI_DOC
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("omzero docs "))
        .collect();
    assert!(
        examples.len() >= 9,
        "the Docs section keeps the worked examples"
    );
    for line in examples {
        let words = example_words(line);
        assert!(find(&ids, &words).is_some(), "`{line}` names no operation");
    }
}
