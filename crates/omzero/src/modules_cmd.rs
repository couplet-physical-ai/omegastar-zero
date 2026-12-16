//! `omzero modules`: install, list, update, switch and remove service modules.

use std::fs;
use std::io::{self, IsTerminal, Read};
use std::path::Path;

use anyhow::{Context, Result};
use clap::Subcommand;
use serde_json::{Value, json};

use omz_mcp::ops::ApiRequest;

use crate::client::{Auth, Client, request, usage};
use crate::render::{Output, render};

#[derive(Debug, Subcommand)]
pub(crate) enum ModulesCommand {
    /// List the service modules with their status
    List,
    /// Show one service module
    Get { id: String },
    /// Install a service module from an omz-module.json file, a manifest URL, an image reference
    /// or the id of an add-on that `omzero services catalog` lists, such as procure
    Install { source: String },
    /// Redeploy a service module; give a new manifest file, URL or image, or read its source again
    Update { id: String, source: Option<String> },
    /// Turn a service module on: its process, routes, operations and UI
    Enable { id: String },
    /// Turn a service module off; its data stays
    Disable { id: String },
    /// Set a declared secret, such as an existing encryption key, and restart the module with it.
    /// The value comes from --value or standard input
    Secret {
        id: String,
        name: String,
        #[arg(long)]
        value: Option<String>,
    },
    /// Remove a service module; --purge also drops its database schema, role and secrets
    Remove {
        id: String,
        #[arg(long)]
        purge: bool,
    },
    /// Print the last lines a service module wrote
    Logs {
        id: String,
        #[arg(long, default_value_t = 200)]
        lines: u32,
    },
}

const SERVICES: &str = "/api/v1/services";

/// The install or update body: a local manifest file is sent as `manifest`, anything else as `source`.
pub(crate) fn source_body(source: &str) -> Result<Value> {
    let path = Path::new(source);
    if path.is_file() {
        let text = fs::read_to_string(path).with_context(|| format!("reading {source}"))?;
        let manifest: Value = serde_json::from_str(&text)
            .map_err(|error| usage(format!("{source} is not JSON: {error}")))?;
        return Ok(json!({ "manifest": manifest }));
    }
    let json_name = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
    if json_name && !source.contains("://") {
        return Err(usage(format!("no such file: {source}")).into());
    }
    Ok(json!({ "source": source }))
}

/// `/api/v1/services/<id>`; module ids are lowercase letters, digits and `_`.
fn one(id: &str) -> Result<String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(usage(format!("{id:?} is not a module id")).into());
    }
    Ok(format!("{SERVICES}/{id}"))
}

/// The request a command sends.
pub(crate) fn to_request(command: &ModulesCommand) -> Result<ApiRequest> {
    Ok(match command {
        ModulesCommand::List => request("GET", SERVICES, None),
        ModulesCommand::Get { id } => request("GET", &one(id)?, None),
        ModulesCommand::Install { source } => request("POST", SERVICES, Some(source_body(source)?)),
        ModulesCommand::Update { id, source } => {
            let body = source.as_deref().map(source_body).transpose()?;
            request("PUT", &one(id)?, Some(body.unwrap_or_else(|| json!({}))))
        }
        ModulesCommand::Enable { id } => {
            request("PATCH", &one(id)?, Some(json!({"enabled": true})))
        }
        ModulesCommand::Disable { id } => {
            request("PATCH", &one(id)?, Some(json!({"enabled": false})))
        }
        ModulesCommand::Remove { id, purge } => {
            let query = if *purge { "?purge=true" } else { "" };
            request("DELETE", &format!("{}{query}", one(id)?), None)
        }
        ModulesCommand::Secret { id, name, value } => {
            let value = value
                .clone()
                .ok_or_else(|| usage("give the secret with --value or on standard input"))?;
            if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Err(usage(format!("{name:?} is not a secret name")).into());
            }
            request(
                "PUT",
                &format!("{}/secrets/{name}", one(id)?),
                Some(json!({ "value": value.trim_end_matches(['\n', '\r']) })),
            )
        }
        ModulesCommand::Logs { id, lines } => {
            request("GET", &format!("{}/logs?lines={lines}", one(id)?), None)
        }
    })
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// Shows a module as `id  version  status  enabled` lines in human output.
fn summary(answer: &Value) -> Option<String> {
    let line = |m: &Value| {
        let on = m
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or_default();
        format!(
            "{:20} {:12} {:10} {}",
            text(m, "id"),
            text(m, "version"),
            text(m, "status"),
            if on { "on" } else { "off" }
        )
    };
    if let Some(items) = answer.get("items").and_then(Value::as_array) {
        let lines: Vec<String> = items.iter().map(line).collect();
        return Some(if lines.is_empty() {
            "no service modules".to_owned()
        } else {
            lines.join("\n")
        });
    }
    answer.get("id").map(|_| {
        let mut lines = vec![line(answer)];
        let detail = text(answer, "detail");
        if !detail.is_empty() {
            lines.push(detail.to_owned());
        }
        let ops: Vec<&str> = answer
            .get("operations")
            .and_then(Value::as_array)
            .map(|ops| ops.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if !ops.is_empty() {
            lines.push(format!("operations: {}", ops.join(", ")));
        }
        lines.join("\n")
    })
}

/// Reads the secret's value from standard input when `--value` was not given and input is piped in.
#[cfg_attr(test, mutants::skip)]
fn with_stdin_value(command: ModulesCommand) -> Result<ModulesCommand> {
    match command {
        ModulesCommand::Secret {
            id,
            name,
            value: None,
        } if !io::stdin().is_terminal() => {
            let mut text = String::new();
            io::stdin()
                .read_to_string(&mut text)
                .context("reading the secret from standard input")?;
            Ok(ModulesCommand::Secret {
                id,
                name,
                value: Some(text),
            })
        }
        other @ (ModulesCommand::List
        | ModulesCommand::Get { .. }
        | ModulesCommand::Install { .. }
        | ModulesCommand::Update { .. }
        | ModulesCommand::Enable { .. }
        | ModulesCommand::Disable { .. }
        | ModulesCommand::Secret { .. }
        | ModulesCommand::Remove { .. }
        | ModulesCommand::Logs { .. }) => Ok(other),
    }
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(command: ModulesCommand, output: Output) -> Result<()> {
    let command = with_stdin_value(command)?;
    let client = Client::from_env()?;
    let answer = client.send(&to_request(&command)?, Auth::Best).await?;
    let text = match (&command, output) {
        (ModulesCommand::Logs { .. }, Output::Human) => text(&answer, "text").to_owned(),
        (ModulesCommand::Remove { id, .. }, Output::Human) => format!("removed {id}"),
        (_, Output::Human) => summary(&answer).unwrap_or_else(|| render(&answer, output)),
        (_, Output::Json) => render(&answer, output),
    };
    if !text.is_empty() {
        println!("{text}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::{ModulesCommand, source_body, summary, to_request};
    use omz_mcp::ops::Payload;

    fn sent(command: &ModulesCommand) -> (String, String, Option<serde_json::Value>) {
        let request = to_request(command).unwrap();
        let body = match request.body {
            Some(Payload::Json(body)) => Some(body),
            Some(Payload::Form(_)) | None => None,
        };
        (request.method, request.uri, body)
    }

    #[test]
    fn files_go_as_manifests_and_the_rest_as_sources() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("omz-module.json");
        fs::write(&file, r#"{"id": "hello"}"#).unwrap();
        let path = file.to_str().unwrap();
        assert_eq!(
            source_body(path).unwrap(),
            json!({"manifest": {"id": "hello"}})
        );
        assert_eq!(
            source_body("ghcr.io/org/app:1").unwrap(),
            json!({"source": "ghcr.io/org/app:1"})
        );
        assert_eq!(
            source_body("https://example.com/omz-module.json").unwrap(),
            json!({"source": "https://example.com/omz-module.json"})
        );
        assert!(source_body("missing/omz-module.json").is_err());
        fs::write(&file, "nope").unwrap();
        assert!(
            source_body(path)
                .unwrap_err()
                .to_string()
                .contains("is not JSON")
        );
    }

    #[test]
    fn reading_commands_send_gets() {
        let cases = [
            (ModulesCommand::List, "/api/v1/services"),
            (
                ModulesCommand::Get { id: "hello".into() },
                "/api/v1/services/hello",
            ),
            (
                ModulesCommand::Logs {
                    id: "hello".into(),
                    lines: 50,
                },
                "/api/v1/services/hello/logs?lines=50",
            ),
        ];
        for (command, uri) in cases {
            assert_eq!(
                sent(&command),
                ("GET".to_owned(), uri.to_owned(), None),
                "{command:?}"
            );
        }
        for bad in ["", "a b", "../x"] {
            assert!(
                to_request(&ModulesCommand::Get { id: bad.into() }).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn writing_commands_send_their_bodies() {
        let id = || "hello".to_owned();
        let one = "/api/v1/services/hello";
        let cases = [
            (
                ModulesCommand::Install {
                    source: "img:1".into(),
                },
                "POST",
                "/api/v1/services",
                json!({"source": "img:1"}),
            ),
            (
                ModulesCommand::Update {
                    id: id(),
                    source: None,
                },
                "PUT",
                one,
                json!({}),
            ),
            (
                ModulesCommand::Update {
                    id: id(),
                    source: Some("img:2".into()),
                },
                "PUT",
                one,
                json!({"source": "img:2"}),
            ),
            (
                ModulesCommand::Enable { id: id() },
                "PATCH",
                one,
                json!({"enabled": true}),
            ),
            (
                ModulesCommand::Disable { id: id() },
                "PATCH",
                one,
                json!({"enabled": false}),
            ),
        ];
        for (command, method, uri, body) in cases {
            assert_eq!(
                sent(&command),
                (method.to_owned(), uri.to_owned(), Some(body)),
                "{command:?}"
            );
        }
    }

    #[test]
    fn secrets_go_as_one_line() {
        let secret = |value: Option<&str>, name: &str| ModulesCommand::Secret {
            id: "hello".into(),
            name: name.into(),
            value: value.map(str::to_owned),
        };
        assert_eq!(
            sent(&secret(Some("k3y\r\n"), "SIGNING_KEY")),
            (
                "PUT".to_owned(),
                "/api/v1/services/hello/secrets/SIGNING_KEY".to_owned(),
                Some(json!({"value": "k3y"}))
            )
        );
        assert!(to_request(&secret(None, "SIGNING_KEY")).is_err());
        assert!(to_request(&secret(Some("x"), "BAD NAME")).is_err());
        assert!(to_request(&secret(Some("x"), "")).is_err());
    }

    #[test]
    fn remove_purges_only_when_asked() {
        let remove = |purge| ModulesCommand::Remove {
            id: "hello".into(),
            purge,
        };
        assert_eq!(sent(&remove(false)).1, "/api/v1/services/hello");
        assert_eq!(
            sent(&remove(true)),
            (
                "DELETE".to_owned(),
                "/api/v1/services/hello?purge=true".to_owned(),
                None
            )
        );
    }

    #[test]
    fn summaries_show_one_line_per_module() {
        let module = json!({"id": "hello", "version": "1.0.0", "status": "running", "enabled": true,
            "detail": "left out: GET /healthz", "operations": ["hello.greet", "hello.list"]});
        assert_eq!(
            summary(&module).unwrap(),
            format!(
                "{:20} {:12} {:10} on\nleft out: GET /healthz\noperations: hello.greet, hello.list",
                "hello", "1.0.0", "running"
            )
        );
        let off =
            json!({"items": [{"id": "x", "version": "2", "status": "stopped", "enabled": false}]});
        assert_eq!(
            summary(&off).unwrap(),
            format!("{:20} {:12} {:10} off", "x", "2", "stopped")
        );
        assert_eq!(
            summary(&json!({"items": []})).unwrap(),
            "no service modules"
        );
        assert_eq!(summary(&json!({"ok": true})), None);
        let bare = json!({"id": "y", "version": "1", "status": "running", "enabled": true, "detail": "", "operations": []});
        assert_eq!(
            summary(&bare).unwrap(),
            format!("{:20} {:12} {:10} on", "y", "1", "running")
        );
    }
}
