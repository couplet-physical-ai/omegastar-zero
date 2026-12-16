//! `omzero <tag> <op> [--<param> value]... [--data json|@file]`: commands made from the server's
//! `/api/openapi.json`, cached per host.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use std::{env, fs};

use anyhow::{Context, Result};
use omz_mcp::ops::{ApiRequest, BODY, Location, Operation, Part, Payload, Required, operations};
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

/// `--file <field>=@<path>`: the file at `path` as form field `field`.
pub(crate) fn file_part(text: &str) -> Result<Part> {
    let (field, path) = text
        .split_once("=@")
        .ok_or_else(|| usage(format!("--file takes <field>=@<path>, not {text}")))?;
    let data = fs::read(path).with_context(|| format!("reading {path}"))?;
    let name = Path::new(path)
        .file_name()
        .map_or_else(|| path.into(), |name| name.to_string_lossy());
    Ok(Part::file(field, &name, None, data))
}

/// `omzero api`: a JSON body from `--data`, or a multipart form from `--file` and `--field`.
pub(crate) fn raw(
    method: &str,
    path: &str,
    data: Option<&str>,
    files: &[String],
    fields: &[String],
) -> Result<ApiRequest> {
    if files.is_empty() && fields.is_empty() {
        return Ok(request(method, path, data.map(self::data).transpose()?));
    }
    let mut parts = Vec::new();
    for text in fields {
        let (name, value) = text
            .split_once('=')
            .ok_or_else(|| usage(format!("--field takes <name>=<value>, not {text}")))?;
        parts.push(Part::text(name, value));
    }
    for text in files {
        parts.push(file_part(text)?);
    }
    let mut api = request(method, path, None);
    api.body = Some(Payload::Form(parts));
    Ok(api)
}

/// Builds the request for `op` from leftover words (path parameters in order), flags and `--data`.
/// For an upload, `--file <field>=@<path>` adds a file and `--<field> value` a text field.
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
    let fields = op.form.iter().flat_map(|form| &form.fields);
    let mut files = Vec::new();
    for (flag, text) in flags {
        if flag == "file" && op.form.is_some() {
            files.push(file_part(text)?);
            continue;
        }
        let (name, schema) = op
            .params
            .iter()
            .map(|p| (&p.name, &p.schema))
            .chain(fields.clone().map(|(name, schema)| (name, schema)))
            .find(|(name, _)| normalize(name) == normalize(flag))
            .ok_or_else(|| usage(format!("unknown option --{flag} for {}", op.id)))?;
        args.insert(name.clone(), typed(schema, text));
    }
    if let Some(body) = body {
        args.insert(BODY.to_owned(), body);
    }
    Ok(op
        .request(&args, files)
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
        let kind = kind(&param.schema);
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
        let required = if body.required == Required::Yes && op.form.is_none() {
            " (required)"
        } else {
            ""
        };
        lines.push(format!(
            "  --data <json or @file>{required}  the request body"
        ));
    }
    if let Some(form) = &op.form {
        for field in &form.files {
            lines.push(format!("  --file {field}=@<path>  upload a file"));
        }
        for (name, schema) in &form.fields {
            lines.push(format!("  --{name} <{}>", kind(schema)));
        }
    }
    lines.join("\n")
}

fn kind(schema: &Value) -> &str {
    schema
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("string")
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

    use omz_mcp::ops::{ApiRequest, Part, Payload, operations};
    use serde_json::{Value, json};

    use super::{Parsed, Refresh, build, cache_file, find, parse, raw, usage_of};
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
                "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}]}},
            "/api/v1/docs/pages/{id}/attachments": {"post": {"operationId": "docs.attachment_upload",
                "summary": "Upload a page attachment",
                "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}],
                "requestBody": {"required": true, "content": {"multipart/form-data": {"schema": {"type": "object", "properties": {
                    "file": {"type": "string", "format": "binary"},
                    "pinned": {"type": "boolean"},
                    "note": {"type": "string"}
                }}}}}}}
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
            ("x tickets get T-1 --data {}", get("/api/v1/x/tickets/T-1")),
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
                    body: Some(Payload::Json(json!({"t": 1}))),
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
        let parsed = parse(&args("x tickets get T-1 --data {\"a\":1}")).unwrap();
        let (op, used) = find(&ops, &parsed.words).unwrap();
        let body = parsed.data.as_deref().map(super::data).transpose().unwrap();
        let error = build(op, &parsed.words[used..], &parsed.flags, body).unwrap_err();
        assert!(error.is::<UsageError>());
        assert!(
            error.to_string().contains("takes no request body"),
            "{error}"
        );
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

    #[test]
    fn uploads_take_files_and_text_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plan.pdf");
        fs::write(&path, b"%PDF").unwrap();
        let ops = operations(&spec());
        let (op, used) = find(&ops, &args("docs attachment-upload")).unwrap();
        assert_eq!(used, 2);
        let flags = vec![
            ("file".to_owned(), format!("file=@{}", path.display())),
            ("pinned".to_owned(), "true".to_owned()),
            ("note".to_owned(), "5".to_owned()),
        ];
        let request = build(op, &args("P1"), &flags, None).unwrap();
        assert_eq!(
            request,
            ApiRequest {
                method: "POST".into(),
                uri: "/api/v1/docs/pages/P1/attachments".into(),
                body: Some(Payload::Form(vec![
                    Part::text("note", "5"),
                    Part::text("pinned", "true"),
                    Part::file(
                        "file",
                        "plan.pdf",
                        Some("application/pdf"),
                        b"%PDF".to_vec()
                    ),
                ])),
            }
        );
        for bad in ["file", "file=plan.pdf", "file=@/nonexistent/x.png"] {
            let flags = vec![("file".to_owned(), bad.to_owned())];
            assert!(build(op, &args("P1"), &flags, None).is_err(), "{bad}");
        }
        let missing = build(op, &args("P1"), &[], None).unwrap_err();
        assert!(missing.is::<UsageError>(), "{missing}");
        let (get, _) = find(&ops, &args("x tickets get")).unwrap();
        let flags = vec![("file".to_owned(), format!("f=@{}", path.display()))];
        let refused = build(get, &args("T-1"), &flags, None).unwrap_err();
        assert!(refused.to_string().contains("--file"), "{refused}");
    }

    #[test]
    fn usage_names_upload_fields() {
        let ops = operations(&spec());
        let (op, _) = find(&ops, &args("docs attachment-upload")).unwrap();
        assert_eq!(
            usage_of(op),
            "docs attachment upload <id>\n  Upload a page attachment\n  POST /api/v1/docs/pages/{id}/attachments\n  \
             --file file=@<path>  upload a file\n  --note <string>\n  --pinned <boolean>"
        );
    }

    #[test]
    fn api_sends_json_or_a_form_with_files_and_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logo.png");
        fs::write(&path, b"png").unwrap();
        let json = raw("post", "/api/v1/x", Some(r#"{"a":1}"#), &[], &[]).unwrap();
        assert_eq!(json.method, "POST");
        assert_eq!(json.uri, "/api/v1/x");
        assert_eq!(json.body, Some(Payload::Json(json!({"a": 1}))));
        assert_eq!(raw("GET", "/h", None, &[], &[]).unwrap().body, None);
        let form = raw(
            "PUT",
            "/api/v1/people/1/photo",
            None,
            &[format!("file=@{}", path.display())],
            &["note=a=b".to_owned()],
        )
        .unwrap();
        assert_eq!(form.method, "PUT");
        assert_eq!(
            form.body,
            Some(Payload::Form(vec![
                Part::text("note", "a=b"),
                Part::file("file", "logo.png", None, b"png".to_vec()),
            ]))
        );
        let bad = raw("POST", "/x", None, &[], &["novalue".to_owned()]).unwrap_err();
        assert!(
            bad.to_string().contains("--field takes <name>=<value>"),
            "{bad}"
        );
        assert!(raw("POST", "/x", None, &["file".to_owned()], &[]).is_err());
        assert!(raw("POST", "/x", Some("{nope"), &[], &[]).is_err());
    }
}
