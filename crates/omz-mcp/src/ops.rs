//! Operations read from an `OpenAPI` document as plain JSON, for the MCP tools and the `omzero` commands.

use std::collections::BTreeSet;

use serde_json::{Map, Value, json};

/// The property of a tool's input that carries the JSON request body.
pub const BODY: &str = "body";

const METHODS: [&str; 5] = ["get", "post", "put", "patch", "delete"];
/// Most JSON nodes one resolved schema may hold.
const MAX_NODES: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Location {
    Path,
    Query,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Required {
    Yes,
    No,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub name: String,
    pub location: Location,
    pub required: Required,
    pub description: Option<String>,
    /// JSON Schema with every `$ref` resolved.
    pub schema: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RequestBody {
    pub required: Required,
    /// JSON Schema with every `$ref` resolved.
    pub schema: Value,
}

/// One API operation.
#[derive(Debug, Clone, PartialEq)]
pub struct Operation {
    /// `<module>.<verb>`, e.g. `people.list`.
    pub id: String,
    /// Upper case, e.g. `GET`.
    pub method: String,
    /// Path template, e.g. `/api/v1/people/{id}`.
    pub path: String,
    pub summary: String,
    pub description: String,
    pub params: Vec<Param>,
    pub body: Option<RequestBody>,
}

/// An operation filled with arguments, ready to send.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiRequest {
    pub method: String,
    /// Path with the path parameters filled in and the query string appended.
    pub uri: String,
    pub body: Option<Value>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OpsError {
    #[error("missing required argument `{name}`")]
    Missing { name: String },
    #[error("unknown argument `{name}`")]
    Unknown { name: String },
}

/// Every operation with an `operationId`, sorted by id.
pub fn operations(spec: &Value) -> Vec<Operation> {
    let Some(paths) = spec.get("paths").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut found: Vec<Operation> = paths
        .iter()
        .flat_map(|(path, item)| {
            METHODS.iter().filter_map(move |method| {
                let op = item.get(*method)?;
                operation(spec, path, method, item, op)
            })
        })
        .collect();
    found.sort_by(|a, b| a.id.cmp(&b.id));
    found
}

fn operation(
    spec: &Value,
    path: &str,
    method: &str,
    item: &Value,
    op: &Value,
) -> Option<Operation> {
    let id = op.get("operationId")?.as_str()?.to_owned();
    let text = |key| {
        op.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let shared = item.get("parameters").and_then(Value::as_array);
    let own = op.get("parameters").and_then(Value::as_array);
    let params = shared
        .into_iter()
        .chain(own)
        .flatten()
        .filter_map(|raw| param(spec, &resolve(spec, raw)))
        .collect();
    Some(Operation {
        id,
        method: method.to_ascii_uppercase(),
        path: path.to_owned(),
        summary: text("summary"),
        description: text("description"),
        params,
        body: op
            .get("requestBody")
            .and_then(|raw| body(spec, &resolve(spec, raw))),
    })
}

fn param(spec: &Value, raw: &Value) -> Option<Param> {
    let location = match raw.get("in")?.as_str()? {
        "path" => Location::Path,
        "query" => Location::Query,
        _ => return None,
    };
    Some(Param {
        name: raw.get("name")?.as_str()?.to_owned(),
        location,
        required: required(
            raw.get("required")
                .or((location == Location::Path).then_some(&Value::Bool(true))),
        ),
        description: raw
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned),
        schema: raw
            .get("schema")
            .map_or_else(|| json!({"type": "string"}), |schema| resolve(spec, schema)),
    })
}

fn body(spec: &Value, raw: &Value) -> Option<RequestBody> {
    let schema = raw.get("content")?.get("application/json")?.get("schema")?;
    Some(RequestBody {
        required: required(raw.get("required")),
        schema: resolve(spec, schema),
    })
}

fn required(value: Option<&Value>) -> Required {
    if value.and_then(Value::as_bool) == Some(true) {
        Required::Yes
    } else {
        Required::No
    }
}

/// Copies `value` with every local `$ref` replaced by its target.
/// A reference already being expanded on the way down, as in a recursive schema, becomes `{}`,
/// and so does everything past a fixed number of copied nodes.
pub fn resolve(spec: &Value, value: &Value) -> Value {
    let mut budget = MAX_NODES;
    expand(spec, value, &mut Vec::new(), &mut budget)
}

fn expand<'a>(
    spec: &'a Value,
    value: &'a Value,
    path: &mut Vec<&'a str>,
    budget: &mut usize,
) -> Value {
    let Some(left) = budget.checked_sub(1) else {
        return json!({});
    };
    *budget = left;
    match value {
        Value::Object(map) => {
            if let Some(target) = map.get("$ref").and_then(Value::as_str) {
                let found = spec.pointer(target.trim_start_matches('#'));
                return match found {
                    Some(found) if !path.contains(&target) => {
                        path.push(target);
                        let expanded = expand(spec, found, path, budget);
                        path.pop();
                        expanded
                    }
                    Some(_) | None => json!({}),
                };
            }
            Value::Object(
                map.iter()
                    .map(|(key, item)| (key.clone(), expand(spec, item, path, budget)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| expand(spec, item, path, budget))
                .collect(),
        ),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => value.clone(),
    }
}

impl Operation {
    /// The MCP tool name: the operation id with `.` turned into `_`.
    pub fn tool_name(&self) -> String {
        self.id.replace('.', "_")
    }

    /// Summary and description, as one text.
    pub fn about(&self) -> String {
        if self.summary.is_empty() {
            self.description.clone()
        } else if self.description.is_empty() {
            self.summary.clone()
        } else {
            format!("{}\n\n{}", self.summary, self.description)
        }
    }

    /// A JSON Schema object: one property per path and query parameter, plus [`BODY`] for the JSON body.
    pub fn input_schema(&self) -> Map<String, Value> {
        let mut properties = Map::new();
        let mut required = Vec::new();
        for param in &self.params {
            let mut schema = param.schema.clone();
            if let (Some(text), Some(object)) = (&param.description, schema.as_object_mut()) {
                object
                    .entry("description")
                    .or_insert_with(|| Value::String(text.clone()));
            }
            properties.insert(param.name.clone(), schema);
            if param.required == Required::Yes {
                required.push(Value::String(param.name.clone()));
            }
        }
        if let Some(body) = &self.body {
            properties.insert(BODY.to_owned(), body.schema.clone());
            if body.required == Required::Yes {
                required.push(Value::String(BODY.to_owned()));
            }
        }
        let mut schema = Map::new();
        schema.insert("type".into(), "object".into());
        schema.insert("properties".into(), Value::Object(properties));
        if !required.is_empty() {
            schema.insert("required".into(), Value::Array(required));
        }
        schema
    }

    /// Fills the path template and the query string from `args`; [`BODY`] becomes the body.
    pub fn request(&self, args: &Map<String, Value>) -> Result<ApiRequest, OpsError> {
        let known: BTreeSet<&str> = self
            .params
            .iter()
            .map(|p| p.name.as_str())
            .chain(self.body.as_ref().map(|_| BODY))
            .collect();
        if let Some(name) = args.keys().find(|name| !known.contains(name.as_str())) {
            return Err(OpsError::Unknown { name: name.clone() });
        }
        let mut path = self.path.clone();
        let mut query = Vec::new();
        for param in &self.params {
            let Some(value) = args.get(&param.name).filter(|v| !v.is_null()) else {
                if param.required == Required::Yes {
                    return Err(OpsError::Missing {
                        name: param.name.clone(),
                    });
                }
                continue;
            };
            let text = encode(&plain(value));
            match param.location {
                Location::Path => path = path.replace(&format!("{{{}}}", param.name), &text),
                Location::Query => query.push(format!("{}={text}", encode(&param.name))),
            }
        }
        let body = args.get(BODY).filter(|v| !v.is_null()).cloned();
        if body.is_none()
            && self
                .body
                .as_ref()
                .is_some_and(|b| b.required == Required::Yes)
        {
            return Err(OpsError::Missing {
                name: BODY.to_owned(),
            });
        }
        if !query.is_empty() {
            path = format!("{path}?{}", query.join("&"));
        }
        Ok(ApiRequest {
            method: self.method.clone(),
            uri: path,
            body,
        })
    }
}

fn plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::Array(_) | Value::Object(_) => {
            value.to_string()
        }
    }
}

/// Percent-encodes everything but RFC 3986 unreserved characters.
fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::{ApiRequest, Location, OpsError, Required, operations, resolve};

    fn spec() -> Value {
        json!({
            "paths": {
                "/api/v1/people/{id}": {
                    "parameters": [{"name": "id", "in": "path", "schema": {"type": "string", "format": "uuid"}}],
                    "get": {"operationId": "people.get", "summary": "Read a person", "description": "With teams."},
                    "patch": {
                        "operationId": "people.update",
                        "parameters": [{"$ref": "#/components/parameters/Fields"}],
                        "requestBody": {"required": true, "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Patch"}}}}
                    },
                    "delete": {"summary": "no operation id, skipped"}
                },
                "/api/v1/people": {
                    "get": {
                        "operationId": "people.list",
                        "parameters": [
                            {"name": "search", "in": "query", "description": "Name or email", "schema": {"type": "string"}},
                            {"name": "limit", "in": "query", "required": false, "schema": {"type": "integer"}},
                            {"name": "x-trace", "in": "header", "schema": {"type": "string"}}
                        ]
                    },
                    "post": {
                        "operationId": "people.photo_upload",
                        "requestBody": {"content": {"multipart/form-data": {"schema": {"type": "object"}}}}
                    }
                }
            },
            "components": {
                "parameters": {"Fields": {"name": "fields", "in": "query", "schema": {"$ref": "#/components/schemas/Fields"}}},
                "schemas": {
                    "Fields": {"type": "array", "items": {"type": "string"}},
                    "Patch": {"type": "object", "properties": {"name": {"type": "string"}, "manager": {"$ref": "#/components/schemas/Ref"}}},
                    "Ref": {"type": "object", "properties": {"id": {"type": "string"}}},
                    "Tree": {"type": "object", "properties": {"child": {"$ref": "#/components/schemas/Tree"}}}
                }
            }
        })
    }

    fn op(id: &str) -> super::Operation {
        operations(&spec())
            .into_iter()
            .find(|o| o.id == id)
            .unwrap()
    }

    fn args(value: Value) -> Map<String, Value> {
        let Value::Object(map) = value else {
            panic!("arguments are an object")
        };
        map
    }

    #[test]
    fn reads_every_operation_with_an_id() {
        let ids: Vec<(String, String, String)> = operations(&spec())
            .into_iter()
            .map(|o| (o.id, o.method, o.path))
            .collect();
        let expected = [
            ("people.get", "GET", "/api/v1/people/{id}"),
            ("people.list", "GET", "/api/v1/people"),
            ("people.photo_upload", "POST", "/api/v1/people"),
            ("people.update", "PATCH", "/api/v1/people/{id}"),
        ];
        let expected: Vec<(String, String, String)> = expected
            .iter()
            .map(|(a, b, c)| ((*a).into(), (*b).into(), (*c).into()))
            .collect();
        assert_eq!(ids, expected);
        assert_eq!(operations(&json!({})).len(), 0);
    }

    #[test]
    fn tool_schemas() {
        let cases = [
            (
                "people.get",
                "people_get",
                "Read a person\n\nWith teams.",
                json!({"type": "object", "properties": {"id": {"type": "string", "format": "uuid"}}, "required": ["id"]}),
            ),
            (
                "people.list",
                "people_list",
                "",
                json!({"type": "object", "properties": {
                    "search": {"type": "string", "description": "Name or email"},
                    "limit": {"type": "integer"}
                }}),
            ),
            (
                "people.update",
                "people_update",
                "",
                json!({"type": "object", "properties": {
                    "id": {"type": "string", "format": "uuid"},
                    "fields": {"type": "array", "items": {"type": "string"}},
                    "body": {"type": "object", "properties": {
                        "name": {"type": "string"},
                        "manager": {"type": "object", "properties": {"id": {"type": "string"}}}
                    }}
                }, "required": ["id", "body"]}),
            ),
            (
                "people.photo_upload",
                "people_photo_upload",
                "",
                json!({"type": "object", "properties": {}}),
            ),
        ];
        for (id, name, about, schema) in cases {
            let op = op(id);
            assert_eq!(op.tool_name(), name);
            assert_eq!(op.about(), about, "{id}");
            assert_eq!(Value::Object(op.input_schema()), schema, "{id}");
        }
    }

    #[test]
    fn about_uses_whichever_text_exists() {
        let mut op = op("people.get");
        op.summary.clear();
        assert_eq!(op.about(), "With teams.");
        op.summary = "Read".into();
        op.description.clear();
        assert_eq!(op.about(), "Read");
    }

    #[test]
    fn params_keep_location_and_requiredness() {
        let update = op("people.update");
        let seen: Vec<(&str, Location, Required)> = update
            .params
            .iter()
            .map(|p| (p.name.as_str(), p.location, p.required))
            .collect();
        assert_eq!(
            seen,
            [
                ("id", Location::Path, Required::Yes),
                ("fields", Location::Query, Required::No)
            ]
        );
    }

    fn nodes(value: &Value) -> usize {
        1 + match value {
            Value::Object(map) => map.values().map(nodes).sum(),
            Value::Array(items) => items.iter().map(nodes).sum(),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => 0,
        }
    }

    #[test]
    fn recursive_refs_expand_once() {
        let spec = spec();
        assert_eq!(
            resolve(&spec, &json!({"$ref": "#/components/schemas/Tree"})),
            json!({"type": "object", "properties": {"child": {}}})
        );
        let mutual = json!({"components": {"schemas": {
            "A": {"properties": {"b": {"$ref": "#/components/schemas/B"}}},
            "B": {"properties": {"a": {"$ref": "#/components/schemas/A"}, "also": {"$ref": "#/components/schemas/C"}}},
            "C": {"type": "string"}
        }}});
        assert_eq!(
            resolve(&mutual, &json!({"$ref": "#/components/schemas/A"})),
            json!({"properties": {"b": {"properties": {"a": {}, "also": {"type": "string"}}}}})
        );
        let twice = json!({"x": {"$ref": "#/components/schemas/C"}, "y": {"$ref": "#/components/schemas/C"}});
        assert_eq!(
            resolve(&mutual, &twice),
            json!({"x": {"type": "string"}, "y": {"type": "string"}})
        );
        assert_eq!(resolve(&spec, &json!({"$ref": "#/nowhere"})), json!({}));
        assert_eq!(
            resolve(&spec, &json!([{"$ref": "#/components/schemas/Ref"}, 1]))[0]["type"],
            json!("object")
        );
    }

    #[test]
    fn wide_schemas_stop_at_the_size_cap() {
        let schemas: Map<String, Value> = (0..30)
            .map(|i| {
                let next = json!({"$ref": format!("#/components/schemas/S{}", i + 1)});
                (
                    format!("S{i}"),
                    json!({"properties": {"l": next, "r": next}}),
                )
            })
            .collect();
        let spec = json!({"components": {"schemas": schemas}});
        let resolved = resolve(&spec, &json!({"$ref": "#/components/schemas/S0"}));
        let size = nodes(&resolved);
        assert!((5_000..=10_000).contains(&size), "{size}");
    }

    #[test]
    fn requests_from_arguments() {
        let get = |uri: &str| ApiRequest {
            method: "GET".into(),
            uri: uri.into(),
            body: None,
        };
        let cases = [
            (
                "people.get",
                json!({"id": "a/b c"}),
                Ok(get("/api/v1/people/a%2Fb%20c")),
            ),
            ("people.list", json!({}), Ok(get("/api/v1/people"))),
            (
                "people.list",
                json!({"search": "ann&bo", "limit": 5}),
                Ok(get("/api/v1/people?search=ann%26bo&limit=5")),
            ),
            (
                "people.list",
                json!({"search": null}),
                Ok(get("/api/v1/people")),
            ),
            (
                "people.update",
                json!({"id": "7", "body": {"name": "x"}, "fields": ["a", "b"]}),
                Ok(ApiRequest {
                    method: "PATCH".into(),
                    uri: "/api/v1/people/7?fields=%5B%22a%22%2C%22b%22%5D".into(),
                    body: Some(json!({"name": "x"})),
                }),
            ),
            (
                "people.get",
                json!({}),
                Err(OpsError::Missing { name: "id".into() }),
            ),
            (
                "people.update",
                json!({"id": "7"}),
                Err(OpsError::Missing {
                    name: "body".into(),
                }),
            ),
            (
                "people.get",
                json!({"id": "7", "x": 1}),
                Err(OpsError::Unknown { name: "x".into() }),
            ),
            (
                "people.get",
                json!({"id": "7", "body": {}}),
                Err(OpsError::Unknown {
                    name: "body".into(),
                }),
            ),
        ];
        for (id, input, expected) in cases {
            assert_eq!(
                op(id).request(&args(input.clone())),
                expected,
                "{id} {input}"
            );
        }
    }
}
