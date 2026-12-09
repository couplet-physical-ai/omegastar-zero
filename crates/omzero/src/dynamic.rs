//! `omzero <tag> <op> [--<param> value]... [--data json|@file]`: commands made from the server's
//! `/api/openapi.json`, cached per host.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use std::{env, fs};

use anyhow::{Context, Result};
use omz_mcp::ops::{ApiRequest, BODY, Location, Operation, Required, operations};
use serde_json::{Map, Value};

use crate::client::{Auth, Client, request, usage};
use crate::render::{Output, render};

const FRESH_FOR: Duration = Duration::from_secs(3600);

/// The words and flags after `omzero`, split up.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Parsed {
    pub(crate) words: Vec<String>,
    pub(crate) flags: Vec<(String, String)>,
    pub(crate) data: Option<String>,
    pub(crate) output: Option<Output>,
    pub(crate) refresh: Refresh,
    pub(crate) help: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refresh {
    #[default]
    WhenStale,
    Now,
}

pub(crate) fn parse(args: &[String]) -> Result<Parsed> {
    let mut parsed = Parsed::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "-h" {
            parsed.help = true;
            continue;
        }
        let Some(flag) = arg.strip_prefix("--") else {
            parsed.words.push(arg.clone());
            continue;
        };
        match flag {
            "json" => parsed.output = Some(Output::Json),
            "refresh" => parsed.refresh = Refresh::Now,
            "help" => parsed.help = true,
            _ => {
                let (name, value) = if let Some((name, value)) = flag.split_once('=') {
                    (name.to_owned(), value.to_owned())
                } else {
                    let value = rest
                        .next()
                        .ok_or_else(|| usage(format!("--{flag} needs a value")))?;
                    (flag.to_owned(), value.clone())
                };
                if name == "data" {
                    parsed.data = Some(value);
                } else {
                    parsed.flags.push((name, value));
                }
            }
        }
    }
    Ok(parsed)
}

fn normalize(text: &str) -> String {
    text.replace(['_', '-'], ".").to_ascii_lowercase()
}

/// The operation named by the longest leading run of `words`, and the words left over.
pub(crate) fn find<'a>(ops: &'a [Operation], words: &[String]) -> Option<(&'a Operation, usize)> {
    (1..=words.len()).rev().find_map(|n| {
        let name = normalize(&words.get(..n)?.join("."));
        ops.iter()
            .find(|op| normalize(&op.id) == name)
            .map(|op| (op, n))
    })
}

/// `--data` text, or the file it names after `@`, as JSON.
pub(crate) fn data(text: &str) -> Result<Value> {
    let json = match text.strip_prefix('@') {
        Some(path) => fs::read_to_string(path).with_context(|| format!("reading {path}"))?,
        None => text.to_owned(),
    };
    Ok(serde_json::from_str(&json)
        .map_err(|error| usage(format!("--data is not JSON: {error}")))?)
}

/// Builds the request for `op` from leftover words (path parameters in order), flags and `--data`.
pub(crate) fn build(
    op: &Operation,
    positional: &[String],
    flags: &[(String, String)],
    body: Option<Value>,
) -> Result<ApiRequest> {
    let mut args = Map::new();
    let mut path_params = op.params.iter().filter(|p| p.location == Location::Path);
    for word in positional {
        let param = path_params
            .next()
            .ok_or_else(|| usage(format!("unexpected argument {word}")))?;
        args.insert(param.name.clone(), Value::String(word.clone()));
    }
    for (flag, text) in flags {
        let param = op
            .params
            .iter()
            .find(|p| normalize(&p.name) == normalize(flag))
            .ok_or_else(|| usage(format!("unknown option --{flag} for {}", op.id)))?;
        args.insert(param.name.clone(), typed(&param.schema, text));
    }
    if let Some(body) = body {
        args.insert(BODY.to_owned(), body);
    }
    Ok(op
        .request(&args)
        .map_err(|error| usage(error.to_string()))?)
}

fn typed(schema: &Value, text: &str) -> Value {
    let kind = schema
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("string");
    if kind == "string" {
        Value::String(text.to_owned())
    } else {
        serde_json::from_str(text).unwrap_or_else(|_text| Value::String(text.to_owned()))
    }
}

/// `$XDG_CACHE_HOME/omegastar-zero`, else `~/.cache/omegastar-zero`.
fn cache_dir() -> Option<PathBuf> {
    env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
        .map(|dir| dir.join("omegastar-zero"))
}

pub(crate) fn cache_file(dir: &Path, base_url: &str) -> PathBuf {
    let host = base_url
        .split("://")
        .last()
        .unwrap_or(base_url)
        .trim_end_matches('/');
    let safe: String = host
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("openapi-{safe}.json"))
}

/// Written less than [`FRESH_FOR`] ago.
fn fresh(path: &Path) -> bool {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .is_ok_and(|time| SystemTime::now().duration_since(time + FRESH_FOR).is_err())
}

async fn spec(client: &Client, refresh: Refresh) -> Result<Value> {
    let path = cache_dir().map(|dir| cache_file(&dir, &client.base));
    if refresh == Refresh::WhenStale
        && let Some(path) = path.as_ref().filter(|p| fresh(p))
        && let Some(cached) = fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
    {
        return Ok(cached);
    }
    let spec = client
        .send(&request("GET", "/api/openapi.json", None), Auth::Best)
        .await?;
    if let Some(path) = path {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        fs::write(&path, spec.to_string())
            .with_context(|| format!("writing {}", path.display()))?;
    }
    Ok(spec)
}

fn listing(ops: &[Operation], prefix: &str) -> String {
    let prefix = normalize(prefix);
    let lines: Vec<String> = ops
        .iter()
        .filter(|op| prefix.is_empty() || normalize(&op.id).starts_with(&format!("{prefix}.")))
        .map(|op| format!("  {:32} {}", op.id.replace(['.', '_'], " "), op.summary))
        .collect();
    if lines.is_empty() {
        "no such commands".to_owned()
    } else {
        lines.join("\n")
    }
}

/// How to call one operation: its words, path parameters in order, options and body.
pub(crate) fn usage_of(op: &Operation) -> String {
    let words = op.id.replace(['.', '_'], " ");
    let path_params: Vec<String> = op
        .params
        .iter()
        .filter(|p| p.location == Location::Path)
        .map(|p| format!("<{}>", p.name))
        .collect();
    let mut lines = vec![
        format!("{} {}", words, path_params.join(" "))
            .trim_end()
            .to_owned(),
        format!("  {}", op.summary),
        format!("  {} {}", op.method, op.path),
    ];
    for param in op.params.iter().filter(|p| p.location == Location::Query) {
        let kind = param
            .schema
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("string");
        let required = if param.required == Required::Yes {
            " (required)"
        } else {
            ""
        };
        let about = param.description.as_deref().unwrap_or_default();
        lines.push(
            format!("  --{} <{kind}>{required}  {about}", param.name)
                .trim_end()
                .to_owned(),
        );
    }
    if let Some(body) = &op.body {
        let required = if body.required == Required::Yes {
            " (required)"
        } else {
            ""
        };
        lines.push(format!(
            "  --data <json or @file>{required}  the request body"
        ));
    }
    lines.join("\n")
}

/// Runs a generated command.
pub(crate) async fn run(args: &[String], default_output: Output) -> Result<()> {
    let parsed = parse(args)?;
    let client = Client::from_env()?;
    let mut ops = operations(&spec(&client, parsed.refresh).await?);
    if find(&ops, &parsed.words).is_none() && parsed.refresh == Refresh::WhenStale {
        ops = operations(&spec(&client, Refresh::Now).await?);
    }
    if parsed.help {
        match find(&ops, &parsed.words) {
            Some((op, _)) => println!("{}", usage_of(op)),
            None => println!("{}", listing(&ops, &parsed.words.join("."))),
        }
        return Ok(());
    }
    let Some((op, used)) = find(&ops, &parsed.words) else {
        let first = parsed.words.first().map_or("", String::as_str);
        return Err(usage(format!(
            "unknown command `{}`. Commands:\n{}",
            parsed.words.join(" "),
            listing(&ops, first)
        ))
        .into());
    };
    let body = parsed.data.as_deref().map(data).transpose()?;
    let request = build(
        op,
        parsed.words.get(used..).unwrap_or_default(),
        &parsed.flags,
        body,
    )?;
    let answer = client.send(&request, Auth::Best).await?;
    let text = render(&answer, parsed.output.unwrap_or(default_output));
    if !text.is_empty() {
        println!("{text}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use omz_mcp::ops::{ApiRequest, operations};
    use serde_json::{Value, json};

    use super::{Parsed, Refresh, build, cache_file, find, parse, usage_of};
    use crate::client::UsageError;
    use crate::render::Output;

    fn args(text: &str) -> Vec<String> {
        text.split(' ').map(str::to_owned).collect()
    }

    fn spec() -> Value {
        json!({"paths": {
            "/api/v1/people": {"get": {"operationId": "people.list", "parameters": [
                {"name": "search", "in": "query", "schema": {"type": "string"}},
                {"name": "limit", "in": "query", "schema": {"type": "integer"}},
                {"name": "include_inactive", "in": "query", "schema": {"type": "boolean"}}
            ]}},
            "/api/v1/people/{id}/photo": {"put": {"operationId": "people.photo_upload",
                "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}]}},
            "/api/v1/x/tickets": {"post": {"operationId": "x.tickets.create",
                "requestBody": {"required": true, "content": {"application/json": {"schema": {"type": "object"}}}}}},
            "/api/v1/x/tickets/{id}": {"get": {"operationId": "x.tickets.get",
                "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}]}}
        }})
    }

    #[test]
    fn parses_words_flags_and_switches() {
        let parsed = parse(&args(
            "people list --search ann --limit=5 --json --refresh --data @f.json",
        ))
        .unwrap();
        assert_eq!(
            parsed,
            Parsed {
                words: args("people list"),
                flags: vec![
                    ("search".into(), "ann".into()),
                    ("limit".into(), "5".into())
                ],
                data: Some("@f.json".into()),
                output: Some(Output::Json),
                refresh: Refresh::Now,
                help: false,
            }
        );
        assert!(parse(&args("people list --search")).is_err());
        assert!(parse(&args("people list --help")).unwrap().help);
        let short = parse(&args("people -h")).unwrap();
        assert!(short.help);
        assert_eq!(short.words, args("people"));
    }

    #[test]
    fn usage_names_path_parameters_options_and_the_body() {
        let ops = operations(&json!({"paths": {
            "/api/v1/x/rooms/{id}/moves": {"post": {"operationId": "x.rooms.move", "summary": "Move a room",
                "parameters": [
                    {"name": "id", "in": "path", "required": true, "schema": {"type": "string"}},
                    {"name": "floor", "in": "query", "required": true, "description": "Target floor", "schema": {"type": "integer"}},
                    {"name": "note", "in": "query", "schema": {}}
                ],
                "requestBody": {"required": true, "content": {"application/json": {"schema": {"type": "object"}}}}}},
            "/api/v1/x/rooms": {"get": {"operationId": "x.rooms.list", "summary": "List rooms",
                "requestBody": {"content": {"application/json": {"schema": {"type": "object"}}}}}}
        }}));
        assert_eq!(
            usage_of(&ops[1]),
            "x rooms move <id>\n  Move a room\n  POST /api/v1/x/rooms/{id}/moves\n  \
             --floor <integer> (required)  Target floor\n  --note <string>\n  \
             --data <json or @file> (required)  the request body"
        );
        assert_eq!(
            usage_of(&ops[0]),
            "x rooms list\n  List rooms\n  GET /api/v1/x/rooms\n  --data <json or @file>  the request body"
        );
    }

    #[test]
    fn command_words_to_requests() {
        let ops = operations(&spec());
        let get = |uri: &str| ApiRequest {
            method: "GET".into(),
            uri: uri.into(),
            body: None,
        };
        let cases = [
            ("people list --search ann", get("/api/v1/people?search=ann")),
            (
                "people list --limit 5 --include-inactive true",
                get("/api/v1/people?limit=5&include_inactive=true"),
            ),
            ("people list --search 5", get("/api/v1/people?search=5")),
            (
                "people list --search \"q\"",
                get("/api/v1/people?search=%22q%22"),
            ),
            ("people list --limit \"q\"", get("/api/v1/people?limit=q")),
            ("x tickets get T-1", get("/api/v1/x/tickets/T-1")),
            (
                "people photo-upload 7",
                ApiRequest {
                    method: "PUT".into(),
                    uri: "/api/v1/people/7/photo".into(),
                    body: None,
                },
            ),
            (
                "x tickets create --data {\"t\":1}",
                ApiRequest {
                    method: "POST".into(),
                    uri: "/api/v1/x/tickets".into(),
                    body: Some(json!({"t": 1})),
                },
            ),
        ];
        for (line, expected) in cases {
            let parsed = parse(&args(line)).unwrap();
            let (op, used) = find(&ops, &parsed.words).unwrap();
            let body = parsed.data.as_deref().map(super::data).transpose().unwrap();
            let request = build(op, &parsed.words[used..], &parsed.flags, body).unwrap();
            assert_eq!(request, expected, "{line}");
        }
    }

    #[test]
    fn usage_mistakes_are_errors() {
        let ops = operations(&spec());
        assert!(find(&ops, &args("people nope")).is_none());
        for line in [
            "people list --nope 1",
            "people list extra",
            "x tickets get",
            "x tickets create",
        ] {
            let parsed = parse(&args(line)).unwrap();
            let (op, used) = find(&ops, &parsed.words).unwrap();
            let error = build(op, &parsed.words[used..], &parsed.flags, None).unwrap_err();
            assert!(error.is::<UsageError>(), "{line}: {error}");
        }
        assert!(super::data("{nope").unwrap_err().is::<UsageError>());
    }

    #[test]
    fn data_reads_files_after_at() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.json");
        fs::write(&path, "{\"a\": [1]}").unwrap();
        assert_eq!(
            super::data(&format!("@{}", path.display())).unwrap(),
            json!({"a": [1]})
        );
        assert!(super::data("@/nonexistent/file.json").is_err());
    }

    #[test]
    fn cache_files_are_named_after_the_host() {
        let dir = Path::new("/c");
        let cases = [
            (
                "https://203.0.113.7:7443",
                "/c/openapi-203.0.113.7_7443.json",
            ),
            (
                "https://work.example.com/",
                "/c/openapi-work.example.com.json",
            ),
            ("http://[::1]:9", "/c/openapi-___1__9.json"),
        ];
        for (url, expected) in cases {
            assert_eq!(cache_file(dir, url), Path::new(expected), "{url}");
        }
    }
}
