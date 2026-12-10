//! A service's `OpenAPI` document, cut down to the operations under its prefix with `<id>.` ids.
//! The server merges it into `/api/openapi.json`, where MCP, the CLI and the docs pick it up.

use serde_json::{Map, Value, json};
use utoipa::openapi::OpenApi;

const METHODS: [&str; 7] = ["get", "post", "put", "patch", "delete", "head", "options"];

/// The kept document, the ids of its operations and what was left out.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Filtered {
    pub(crate) doc: Value,
    pub(crate) operations: Vec<String>,
    pub(crate) dropped: Vec<String>,
}

/// Keeps the operations under `/api/v1/<id>` whose `operationId` starts with `<id>.` and tags them `<id>`.
/// Their own security requirements go, since the server signs the caller in.
/// Every component becomes `<id>.<name>`, so documents of different modules never collide.
pub(crate) fn filter(doc: &Value, id: &str, name: &str, version: &str) -> Filtered {
    let prefix = format!("/api/v1/{id}");
    let own = format!("{id}.");
    let mut paths = Map::new();
    let mut operations = Vec::new();
    let mut dropped = Vec::new();
    let empty = Map::new();
    let items = doc
        .get("paths")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    for (path, item) in items {
        if path != &prefix && !path.starts_with(&format!("{prefix}/")) {
            dropped.push(path.clone());
            continue;
        }
        let mut kept = Map::new();
        if let Some(shared) = item.get("parameters") {
            kept.insert("parameters".into(), shared.clone());
        }
        for method in METHODS {
            let Some(op) = item.get(method) else {
                continue;
            };
            let op_id = op.get("operationId").and_then(Value::as_str);
            match (op_id, op.as_object()) {
                (Some(op_id), Some(object)) if op_id.starts_with(&own) => {
                    let mut object = object.clone();
                    object.remove("security");
                    object.insert("tags".into(), json!([id]));
                    kept.insert(method.into(), Value::Object(object));
                    operations.push(op_id.to_owned());
                }
                (Some(_) | None, Some(_) | None) => {
                    dropped.push(format!("{} {path}", method.to_ascii_uppercase()));
                }
            }
        }
        if kept.keys().any(|key| key != "parameters") {
            paths.insert(path.clone(), Value::Object(kept));
        }
    }
    let components = doc
        .get("components")
        .and_then(Value::as_object)
        .map(|c| {
            c.iter()
                .filter(|(kind, _)| *kind != "securitySchemes")
                .map(|(kind, entries)| (kind.clone(), renamed_keys(entries, id)))
                .collect::<Map<String, Value>>()
        })
        .unwrap_or_default();
    let mut out = json!({
        "openapi": "3.1.0",
        "info": {"title": name, "version": version},
        "paths": paths,
        "tags": [{"name": id, "description": name}],
    });
    if !components.is_empty()
        && let Some(object) = out.as_object_mut()
    {
        object.insert("components".into(), Value::Object(components));
    }
    rename_refs(&mut out, id);
    operations.sort();
    Filtered {
        doc: out,
        operations,
        dropped,
    }
}

fn renamed_keys(entries: &Value, id: &str) -> Value {
    match entries.as_object() {
        Some(map) => Value::Object(
            map.iter()
                .map(|(name, value)| (format!("{id}.{name}"), value.clone()))
                .collect(),
        ),
        None => entries.clone(),
    }
}

fn rename_refs(value: &mut Value, id: &str) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                match (key.as_str(), item.as_str()) {
                    ("$ref", Some(target)) => {
                        if let Some(rest) = target.strip_prefix("#/components/")
                            && let Some((kind, name)) = rest.split_once('/')
                        {
                            *item = Value::String(format!("#/components/{kind}/{id}.{name}"));
                        }
                    }
                    _ => rename_refs(item, id),
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| rename_refs(item, id)),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

/// The kept document as the server's `OpenAPI` type, or why it cannot be read.
pub(crate) fn parse(doc: &Value) -> Result<OpenApi, String> {
    serde_json::from_value(doc.clone()).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{filter, parse};

    fn service_doc() -> Value {
        json!({
            "openapi": "3.0.3",
            "info": {"title": "Hello", "version": "1"},
            "paths": {
                "/api/v1/hello/greetings": {
                    "get": {"operationId": "hello.greetings_list", "summary": "List greetings",
                            "security": [{"bearer": []}],
                            "responses": {"200": {"description": "ok", "content": {"application/json":
                                {"schema": {"$ref": "#/components/schemas/Greetings"}}}}}},
                    "post": {"operationId": "createGreeting", "responses": {"201": {"description": "made"}}}
                },
                "/api/v1/hello/greetings/{id}": {
                    "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}],
                    "delete": {"operationId": "hello.greetings_delete", "responses": {"204": {"description": "gone"}}}
                },
                "/healthz": {"get": {"operationId": "hello.health", "responses": {"200": {"description": "ok"}}}},
                "/api/v1/hellothere": {"get": {"operationId": "hello.other", "responses": {"200": {"description": "ok"}}}}
            },
            "components": {
                "schemas": {
                    "Greetings": {"type": "object", "properties": {"items": {"type": "array",
                        "items": {"$ref": "#/components/schemas/Greeting"}}}},
                    "Greeting": {"type": "object", "properties": {"message": {"type": "string"}}}
                },
                "securitySchemes": {"bearer": {"type": "http", "scheme": "bearer"}}
            }
        })
    }

    #[test]
    fn keeps_own_operations_under_the_prefix_only() {
        let out = filter(&service_doc(), "hello", "Hello", "0.1.0");
        assert_eq!(
            out.operations,
            ["hello.greetings_delete", "hello.greetings_list"]
        );
        assert_eq!(
            out.dropped,
            [
                "POST /api/v1/hello/greetings",
                "/api/v1/hellothere",
                "/healthz"
            ]
        );
        let paths = out.doc["paths"].as_object().unwrap();
        assert_eq!(paths.len(), 2);
        let list = &paths["/api/v1/hello/greetings"]["get"];
        assert_eq!(list["tags"], json!(["hello"]));
        assert!(list.get("security").is_none());
        assert_eq!(
            paths["/api/v1/hello/greetings/{id}"]["parameters"][0]["name"],
            "id"
        );
        assert_eq!(
            out.doc["info"],
            json!({"title": "Hello", "version": "0.1.0"})
        );
    }

    #[test]
    fn components_and_their_references_carry_the_module_id() {
        let out = filter(&service_doc(), "hello", "Hello", "0.1.0");
        let schemas = out.doc["components"]["schemas"].as_object().unwrap();
        let names: Vec<&String> = schemas.keys().collect();
        assert_eq!(names, ["hello.Greeting", "hello.Greetings"]);
        assert!(out.doc["components"].get("securitySchemes").is_none());
        assert_eq!(
            schemas["hello.Greetings"]["properties"]["items"]["items"]["$ref"],
            "#/components/schemas/hello.Greeting"
        );
        let reply = &out.doc["paths"]["/api/v1/hello/greetings"]["get"]["responses"]["200"];
        assert_eq!(
            reply["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/hello.Greetings"
        );
    }

    #[test]
    fn the_kept_document_reads_as_an_openapi_value() {
        let out = filter(&service_doc(), "hello", "Hello", "0.1.0");
        let parsed = parse(&out.doc).unwrap();
        let back = serde_json::to_value(&parsed).unwrap();
        assert_eq!(
            back["paths"]["/api/v1/hello/greetings"]["get"]["operationId"],
            "hello.greetings_list"
        );
        assert!(parse(&json!({"paths": 3})).is_err());
    }

    #[test]
    fn a_document_without_paths_keeps_nothing() {
        let out = filter(&json!({"openapi": "3.1.0"}), "hello", "Hello", "1");
        assert_eq!(out.operations, Vec::<String>::new());
        assert_eq!(out.doc["paths"], json!({}));
        assert!(out.doc.get("components").is_none());
    }
}
