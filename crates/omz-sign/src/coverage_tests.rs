//! Every Sign route is agent-operable: it has an operation id, which gives it an MCP tool on `/mcp`
//! and a command in `omzero`, and the operation table below is the whole Sign API (`contract/sign.md`).

use std::collections::{BTreeMap, BTreeSet};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode};
use omz_core::auth::setup_authenticator;
use omz_core::{AppState, Config};
use serde_json::Value;
use tower::ServiceExt;

use super::spec;

const BASE: &str = "/api/v1/sign";

/// Method, path under [`BASE`], operation id.
const TABLE: &[(&str, &str, &str)] = &[
    ("GET", "/info", "sign.info"),
    ("GET", "/documents", "sign.documents_list"),
    ("POST", "/documents", "sign.documents_create"),
    ("GET", "/documents/{id}", "sign.documents_get"),
    ("PATCH", "/documents/{id}", "sign.documents_update"),
    ("DELETE", "/documents/{id}", "sign.documents_delete"),
    ("PUT", "/documents/{id}/recipients", "sign.recipients_set"),
    ("PUT", "/documents/{id}/fields", "sign.fields_set"),
    ("POST", "/documents/{id}/send", "sign.documents_send"),
    ("GET", "/documents/{id}/links", "sign.documents_links"),
    ("POST", "/documents/{id}/remind", "sign.documents_remind"),
    ("POST", "/documents/{id}/void", "sign.documents_void"),
    ("GET", "/documents/{id}/file", "sign.documents_file"),
    ("GET", "/documents/{id}/audit", "sign.documents_audit"),
    ("GET", "/documents/{id}/shares", "sign.shares_list"),
    ("POST", "/documents/{id}/shares", "sign.shares_create"),
    ("DELETE", "/shares/{share_id}", "sign.shares_revoke"),
    ("GET", "/templates", "sign.templates_list"),
    ("POST", "/templates", "sign.templates_create"),
    ("GET", "/templates/{id}", "sign.templates_get"),
    ("PATCH", "/templates/{id}", "sign.templates_update"),
    ("DELETE", "/templates/{id}", "sign.templates_delete"),
    (
        "PUT",
        "/templates/{id}/recipients",
        "sign.template_recipients_set",
    ),
    ("PUT", "/templates/{id}/fields", "sign.template_fields_set"),
    ("POST", "/templates/{id}/use", "sign.templates_use"),
    ("GET", "/templates/{id}/file", "sign.templates_file"),
    (
        "POST",
        "/templates/{id}/public-link",
        "sign.public_link_create",
    ),
    (
        "PATCH",
        "/templates/{id}/public-link",
        "sign.public_link_update",
    ),
    (
        "DELETE",
        "/templates/{id}/public-link",
        "sign.public_link_delete",
    ),
    ("GET", "/admin/status", "sign.admin_status"),
    ("POST", "/admin/install", "sign.admin_install"),
    ("POST", "/admin/enable", "sign.admin_enable"),
    ("POST", "/admin/disable", "sign.admin_disable"),
    ("POST", "/admin/remove", "sign.admin_remove"),
    ("POST", "/admin/reconfigure", "sign.admin_reconfigure"),
    ("POST", "/admin/sync", "sign.admin_sync"),
    ("GET", "/admin/certificate", "sign.admin_certificate_get"),
    ("PUT", "/admin/certificate", "sign.admin_certificate_set"),
    (
        "DELETE",
        "/admin/certificate",
        "sign.admin_certificate_reset",
    ),
];

/// Routes served on purpose without an operation id: the live stream for open screens, the engine's
/// webhooks and the public share links.
const NOT_TOOLS: &[(&str, &str)] = &[
    ("GET", "/events"),
    ("POST", "/hooks"),
    ("GET", "/shared/{token}"),
];

/// The `POST`s that only read, flagged `x-omz-read-only`.
const READ_ONLY_POSTS: &[&str] = &[];

/// Operations that stop something or overwrite it, so MCP clients ask before running them.
const DESTRUCTIVE: &[&str] = &[
    "sign.documents_void",
    "sign.admin_disable",
    "sign.admin_remove",
    "sign.admin_certificate_reset",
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
    assert_eq!(TABLE.len(), 39);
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
        assert_eq!(op.tags, ["sign"], "{id}");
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
        assert!(tool.starts_with("sign_"), "{tool}");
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
            "sign".to_owned(),
            id.trim_start_matches("sign.").replace('_', "-"),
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
            "{id}" => "7",
            "{share_id}" => "00000000-0000-7000-8000-000000000000",
            "{token}" => "abc",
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
