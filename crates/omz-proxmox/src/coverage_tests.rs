//! Every Proxmox route is agent-operable: it has an operation id, which gives it an MCP tool on `/mcp`
//! and a command in `omzero`, and the table below is the whole Proxmox API.

use std::collections::{BTreeMap, BTreeSet};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode};
use omz_core::auth::setup_authenticator;
use omz_core::{AppState, Config};
use serde_json::Value;
use tower::ServiceExt;

use super::spec;

const BASE: &str = "/api/v1/proxmox";

/// Method, path under [`BASE`], operation id.
const TABLE: &[(&str, &str, &str)] = &[
    ("GET", "/overview", "proxmox.overview"),
    ("GET", "/events", "proxmox.events"),
    ("GET", "/nodes/{id}", "proxmox.node_get"),
    ("GET", "/guests", "proxmox.guest_list"),
    ("GET", "/storage", "proxmox.storage_list"),
    ("GET", "/history", "proxmox.history"),
    ("GET", "/tasks", "proxmox.task_list"),
    ("GET", "/tasks/{node}/{upid}/log", "proxmox.task_log"),
    ("GET", "/journal", "proxmox.journal"),
    ("GET", "/alerts", "proxmox.alert_list"),
    ("GET", "/settings", "proxmox.settings_get"),
    ("PUT", "/settings", "proxmox.settings_put"),
    ("GET", "/hosts", "proxmox.host_list"),
    ("POST", "/hosts", "proxmox.host_add"),
    ("DELETE", "/hosts/{id}", "proxmox.host_remove"),
    ("POST", "/hosts/{id}/test", "proxmox.host_test"),
    ("POST", "/enroll-codes", "proxmox.enroll_code"),
    ("GET", "/enroll.sh", "proxmox.enroll_script"),
    ("POST", "/enroll", "proxmox.enroll"),
];

/// The `POST`s that only read, flagged `x-omz-read-only`.
const READ_ONLY_POSTS: &[&str] = &["proxmox.host_test"];

/// Streams that never end, which a one-shot command cannot show.
const STREAMS: &[&str] = &["proxmox.events"];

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
    for (path, item) in doc["paths"].as_object().unwrap() {
        for method in METHODS {
            let Some(op) = item.get(method) else { continue };
            let Some(id) = op.get("operationId").and_then(Value::as_str) else {
                continue;
            };
            let text = |key: &str| op[key].as_str().unwrap_or_default().to_owned();
            let params = op["parameters"]
                .as_array()
                .into_iter()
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

fn tool_name(id: &str) -> String {
    id.replace('.', "_")
}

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
        assert_eq!(op.tags, ["proxmox"], "{id}");
        assert_eq!(
            op.path_params,
            template_params(&op.path),
            "{id}: path parameters must match {}",
            op.path
        );
        let tool = tool_name(&id);
        assert!(
            (1..=64).contains(&tool.len())
                && tool.starts_with("proxmox_")
                && tool
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
            "{tool} is not a valid MCP tool name"
        );
    }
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
        let dashed = [
            "proxmox".to_owned(),
            id.trim_start_matches("proxmox.").replace('_', "-"),
        ];
        assert_eq!(find(&ids, &dashed), Some((id.as_str(), 2)), "{id} dashed");
    }
}

#[test]
fn mcp_hints_follow_the_method() {
    for (id, op) in operations(&document()) {
        assert_eq!(
            op.read_only,
            READ_ONLY_POSTS.contains(&id.as_str()),
            "{id}: x-omz-read-only"
        );
        assert!(
            !op.destructive,
            "{id}: deletes are destructive by their method"
        );
    }
}

fn filled(path: &str) -> String {
    path.split('/')
        .map(|seg| match seg {
            "{id}" => "00000000-0000-7000-8000-000000000000",
            "{node}" => "omzlab%2Fpve-1",
            "{upid}" => "UPID:pve-1:0001:0002:6B22D22F:vzdump:102:root@pam:",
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
    let paths: BTreeSet<String> = documented.iter().map(|(_, p)| p.clone()).collect();
    for path in &paths {
        for method in METHODS {
            let method = method.to_ascii_uppercase();
            let (code, body) = status(&router, &method, path).await;
            if documented.contains(&(method.clone(), path.clone())) {
                assert!(
                    routed(code, &body),
                    "{method} {path} has an operation id but no route: {code}"
                );
            } else {
                assert!(
                    !routed(code, &body),
                    "{method} {path} is served without an operation id: {code}"
                );
            }
        }
    }
}

const MCP_DOC: &str = include_str!("../../../docs/agents/mcp.md");
const CLI_DOC: &str = include_str!("../../../docs/agents/cli.md");
const MODULE_DOC: &str = include_str!("../../../docs/modules/proxmox.md");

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

/// Words of an `omzero proxmox …` line, without the quoted body or the trailing comment.
fn example_words(line: &str) -> Vec<String> {
    let line = line.split("  #").next().unwrap_or_default();
    line.split_whitespace()
        .skip(1)
        .take_while(|w| !w.starts_with("--") && !w.starts_with('\''))
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_cli_examples_cover_every_operation() {
    let ids: Vec<String> = operations(&document()).into_keys().collect();
    let mut named = BTreeSet::new();
    for doc in [CLI_DOC, MODULE_DOC] {
        for line in doc
            .lines()
            .map(|line| line.trim().trim_matches('`'))
            .filter(|line| line.starts_with("omzero proxmox "))
        {
            let words = example_words(line);
            let (id, _) =
                find(&ids, &words).unwrap_or_else(|| panic!("`{line}` names no operation"));
            named.insert(id.to_owned());
        }
    }
    let missing: Vec<&String> = ids
        .iter()
        .filter(|id| !named.contains(*id) && !STREAMS.contains(&id.as_str()))
        .collect();
    assert!(missing.is_empty(), "no CLI example for {missing:?}");
}
