//! Operations read from an `OpenAPI` document as plain JSON, for the MCP tools and the `omzero` commands.

use std::collections::BTreeSet;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};

/// The property of a tool's input that carries the JSON request body.
pub const BODY: &str = "body";
/// The property of a tool's input that carries the files of a `multipart/form-data` body.
pub const FILES: &str = "files";
/// Most bytes the base64 `files` of one call may hold once decoded.
pub const MAX_FILES_BYTES: usize = 25 << 20;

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

/// A `multipart/form-data` request body.
#[derive(Debug, Clone, PartialEq)]
pub struct Form {
    pub required: Required,
    /// Fields sent as files, such as `file`.
    pub files: Vec<String>,
    /// The other fields, sent as text, with their JSON Schema.
    pub fields: Vec<(String, Value)>,
}

/// One part of a `multipart/form-data` body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    pub name: String,
    /// The file name; `None` for a text field.
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

impl Part {
    pub fn text(name: &str, value: &str) -> Self {
        Self {
            name: name.to_owned(),
            filename: None,
            content_type: None,
            data: value.as_bytes().to_vec(),
        }
    }

    /// A file part; without a content type it is guessed from the file name.
    pub fn file(name: &str, filename: &str, content_type: Option<&str>, data: Vec<u8>) -> Self {
        Self {
            name: name.to_owned(),
            filename: Some(filename.to_owned()),
            content_type: Some(
                content_type
                    .unwrap_or_else(|| guess_type(filename))
                    .to_owned(),
            ),
            data,
        }
    }
}

/// A request body.
#[derive(Debug, Clone, PartialEq)]
pub enum Payload {
    Json(Value),
    Form(Vec<Part>),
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
    /// The JSON request body.
    pub body: Option<RequestBody>,
    /// The `multipart/form-data` request body, which an operation may take instead of JSON.
    pub form: Option<Form>,
    /// What calling it does, which MCP clients see as tool annotations.
    pub effect: Effect,
}

/// What an operation does to the server.
/// The method decides, unless the operation says otherwise with `x-omz-destructive: true`
/// or `x-omz-read-only: true` (a `POST` that only reads, such as a search or a preflight check).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    /// Changes nothing: `GET`, or marked `x-omz-read-only`.
    ReadOnly,
    /// Deletes or replaces something: `DELETE`, or marked `x-omz-destructive`.
    Destructive,
    /// Sets a value; sending it twice is the same as once: `PUT`.
    Idempotent,
    /// Anything else, such as a `POST` that creates.
    Write,
}

/// Extension that marks an operation [`Effect::Destructive`] whatever its method.
pub const DESTRUCTIVE_EXTENSION: &str = "x-omz-destructive";
/// Extension that marks an operation [`Effect::ReadOnly`] whatever its method.
pub const READ_ONLY_EXTENSION: &str = "x-omz-read-only";

fn effect(method: &str, op: &Value) -> Effect {
    let marked = |key: &str| op.get(key).and_then(Value::as_bool) == Some(true);
    if marked(DESTRUCTIVE_EXTENSION) {
        Effect::Destructive
    } else if marked(READ_ONLY_EXTENSION) || method == "get" {
        Effect::ReadOnly
    } else if method == "delete" {
        Effect::Destructive
    } else if method == "put" {
        Effect::Idempotent
    } else {
        Effect::Write
    }
}

/// An operation filled with arguments, ready to send.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiRequest {
    pub method: String,
    /// Path with the path parameters filled in and the query string appended.
    pub uri: String,
    pub body: Option<Payload>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OpsError {
    #[error("missing required argument `{name}`")]
    Missing { name: String },
    #[error("unknown argument `{name}`")]
    Unknown { name: String },
    #[error("invalid `{name}`: {reason}")]
    Invalid { name: String, reason: String },
    #[error("the files hold more than {limit} bytes")]
    TooLarge { limit: usize },
    #[error("send either `body` or files and form fields, not both")]
    Both,
    #[error("`{op}` takes no request body; give its parameters as arguments of their own")]
    NoBody { op: String },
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
        form: op
            .get("requestBody")
            .and_then(|raw| form(spec, &resolve(spec, raw))),
        effect: effect(method, op),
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

fn form(spec: &Value, raw: &Value) -> Option<Form> {
    let schema = resolve(
        spec,
        raw.get("content")?
            .get("multipart/form-data")?
            .get("schema")?,
    );
    let mut form = Form {
        required: required(raw.get("required")),
        files: Vec::new(),
        fields: Vec::new(),
    };
    let properties = schema.get("properties").and_then(Value::as_object);
    for (name, field) in properties.into_iter().flatten() {
        if is_binary(field) || field.get("items").is_some_and(is_binary) {
            form.files.push(name.clone());
        } else {
            form.fields.push((name.clone(), field.clone()));
        }
    }
    Some(form)
}

fn is_binary(schema: &Value) -> bool {
    schema.get("format").and_then(Value::as_str) == Some("binary")
        || schema.get("contentMediaType").is_some()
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

    /// A JSON Schema object: one property per path and query parameter, plus [`BODY`] for the JSON body,
    /// or [`FILES`] and one property per text field for a `multipart/form-data` body.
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
            if body.required == Required::Yes && self.form.is_none() {
                required.push(Value::String(BODY.to_owned()));
            }
        }
        if let Some(form) = &self.form {
            for (name, schema) in &form.fields {
                properties
                    .entry(name.clone())
                    .or_insert_with(|| schema.clone());
            }
            properties.insert(FILES.to_owned(), files_schema(&form.files));
            if form.required == Required::Yes && self.body.is_none() {
                required.push(Value::String(FILES.to_owned()));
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

    /// The form's text fields that are not also parameters.
    fn text_fields(&self) -> Vec<&str> {
        self.form
            .iter()
            .flat_map(|form| form.fields.iter().map(|(name, _)| name.as_str()))
            .filter(|name| self.params.iter().all(|p| p.name != *name))
            .collect()
    }

    /// Fills the path template and the query string from `args`. [`BODY`] becomes a JSON body;
    /// `files`, the base64 [`FILES`] and the form's text fields become a `multipart/form-data` body.
    pub fn request(
        &self,
        args: &Map<String, Value>,
        files: Vec<Part>,
    ) -> Result<ApiRequest, OpsError> {
        let mut known: BTreeSet<&str> = self.params.iter().map(|p| p.name.as_str()).collect();
        let empty = |v: &Value| v.is_null() || v.as_object().is_some_and(Map::is_empty);
        if self.body.is_none() && args.get(BODY).is_some_and(|v| !empty(v)) {
            return Err(OpsError::NoBody {
                op: self.id.clone(),
            });
        }
        known.insert(BODY);
        if self.form.is_some() {
            known.insert(FILES);
            known.extend(self.text_fields());
        }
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
        let body = self.payload(args, files)?;
        if !query.is_empty() {
            path = format!("{path}?{}", query.join("&"));
        }
        Ok(ApiRequest {
            method: self.method.clone(),
            uri: path,
            body,
        })
    }

    fn payload(
        &self,
        args: &Map<String, Value>,
        mut files: Vec<Part>,
    ) -> Result<Option<Payload>, OpsError> {
        let present = |name: &str| args.get(name).filter(|v| !v.is_null());
        if let Some(value) = present(FILES) {
            files.extend(decode_files(value)?);
        }
        let mut parts: Vec<Part> = self
            .text_fields()
            .into_iter()
            .filter_map(|name| present(name).map(|value| Part::text(name, &plain(value))))
            .collect();
        parts.extend(files);
        let json = present(BODY).filter(|_| self.body.is_some()).cloned();
        match (&self.form, json) {
            (None, _) if !parts.is_empty() => Err(OpsError::Unknown {
                name: FILES.to_owned(),
            }),
            (Some(_), Some(_)) if !parts.is_empty() => Err(OpsError::Both),
            (Some(form), None) if !parts.is_empty() || self.body.is_none() => {
                if parts.is_empty() {
                    return if form.required == Required::Yes {
                        Err(OpsError::Missing {
                            name: FILES.to_owned(),
                        })
                    } else {
                        Ok(None)
                    };
                }
                Ok(Some(Payload::Form(parts)))
            }
            (None | Some(_), json) => {
                if json.is_none()
                    && self
                        .body
                        .as_ref()
                        .is_some_and(|b| b.required == Required::Yes)
                {
                    return Err(OpsError::Missing {
                        name: BODY.to_owned(),
                    });
                }
                Ok(json.map(Payload::Json))
            }
        }
    }
}

/// The JSON Schema of [`FILES`], naming the fields an operation expects files in.
pub fn files_schema(fields: &[String]) -> Value {
    let expected = if fields.is_empty() {
        String::new()
    } else {
        format!(" Fields: {}.", fields.join(", "))
    };
    json!({
        "type": "array",
        "description": format!(
            "Files sent as multipart/form-data, at most {} MiB in all.{expected}",
            MAX_FILES_BYTES >> 20
        ),
        "items": {
            "type": "object",
            "properties": {
                "field": {"type": "string", "description": "Form field name"},
                "filename": {"type": "string"},
                "content_base64": {"type": "string", "description": "File content, base64"},
                "content_type": {"type": "string", "description": "Guessed from the file name when left out"}
            },
            "required": ["field", "filename", "content_base64"]
        }
    })
}

/// The parts of a [`FILES`] argument, at most [`MAX_FILES_BYTES`] decoded.
pub fn decode_files(value: &Value) -> Result<Vec<Part>, OpsError> {
    let invalid = |reason: String| OpsError::Invalid {
        name: FILES.to_owned(),
        reason,
    };
    let items = value
        .as_array()
        .ok_or_else(|| invalid("must be an array".to_owned()))?;
    let mut total = 0;
    let mut parts = Vec::new();
    for item in items {
        let text = |key| item.get(key).and_then(Value::as_str);
        let (Some(field), Some(filename), Some(content)) =
            (text("field"), text("filename"), text("content_base64"))
        else {
            return Err(invalid(
                "each file needs field, filename and content_base64".to_owned(),
            ));
        };
        let data = STANDARD
            .decode(content)
            .map_err(|error| invalid(format!("{filename} is not base64: {error}")))?;
        total += data.len();
        if total > MAX_FILES_BYTES {
            return Err(OpsError::TooLarge {
                limit: MAX_FILES_BYTES,
            });
        }
        parts.push(Part::file(field, filename, text("content_type"), data));
    }
    Ok(parts)
}

/// A content type for `filename` from its extension.
pub fn guess_type(filename: &str) -> &'static str {
    let extension = filename
        .rsplit_once('.')
        .map_or_default(|(_, extension)| extension.to_ascii_lowercase());
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "pdf" => "application/pdf",
        "txt" | "md" => "text/plain",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        _ => "application/octet-stream",
    }
}

/// The `Content-Type` with its boundary and the body of a `multipart/form-data` request.
pub fn multipart(parts: &[Part]) -> (String, Vec<u8>) {
    let boundary = (0..1024)
        .map(|n| format!("omz-form-{n}"))
        .find(|b| {
            parts
                .iter()
                .all(|p| !p.data.windows(b.len()).any(|w| w == b.as_bytes()))
        })
        .unwrap_or_default();
    let mut body = Vec::new();
    for part in parts {
        let filename = part
            .filename
            .as_ref()
            .map_or_default(|name| format!("; filename=\"{}\"", quoted(name)));
        let kind = part
            .content_type
            .as_ref()
            .map_or_default(|kind| format!("\r\nContent-Type: {}", quoted(kind)));
        let head = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"{filename}{kind}\r\n\r\n",
            quoted(&part.name)
        );
        body.extend_from_slice(head.as_bytes());
        body.extend_from_slice(&part.data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

/// `text` safe inside a quoted header parameter.
fn quoted(text: &str) -> String {
    text.replace('"', "%22").replace(['\r', '\n'], " ")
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

    use super::{
        ApiRequest, Effect, Location, MAX_FILES_BYTES, OpsError, Part, Payload, Required,
        guess_type, multipart, operations, resolve,
    };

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
                        "requestBody": {"required": true, "content": {"multipart/form-data": {"schema": {"$ref": "#/components/schemas/Photo"}}}}
                    }
                },
                "/api/v1/people/import": {
                    "post": {
                        "operationId": "people.import",
                        "requestBody": {"required": true, "content": {
                            "application/json": {"schema": {"type": "object"}},
                            "multipart/form-data": {"schema": {"type": "object", "properties": {
                                "sheets": {"type": "array", "items": {"type": "string", "contentMediaType": "text/csv"}}
                            }}}
                        }}
                    }
                },
                "/api/v1/people/{id}/card": {
                    "post": {
                        "operationId": "people.card_upload",
                        "parameters": [{"name": "id", "in": "path", "schema": {"type": "string"}}],
                        "requestBody": {"content": {"multipart/form-data": {"schema": {"type": "object", "properties": {
                            "id": {"type": "string"}, "label": {"type": "string"}, "file": {"type": "string", "format": "binary"}
                        }}}}}
                    }
                }
            },
            "components": {
                "parameters": {"Fields": {"name": "fields", "in": "query", "schema": {"$ref": "#/components/schemas/Fields"}}},
                "schemas": {
                    "Fields": {"type": "array", "items": {"type": "string"}},
                    "Patch": {"type": "object", "properties": {"name": {"type": "string"}, "manager": {"$ref": "#/components/schemas/Ref"}}},
                    "Ref": {"type": "object", "properties": {"id": {"type": "string"}}},
                    "Photo": {"type": "object", "properties": {"file": {"type": "string", "format": "binary"}, "caption": {"type": "string"}}},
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
    fn people_delete_is_a_destructive_tool() {
        let doc = serde_json::to_value((omz_people::spec().openapi)()).unwrap();
        let op = operations(&doc)
            .into_iter()
            .find(|op| op.id == "people.delete")
            .expect("people.delete is an operation");
        assert_eq!(op.tool_name(), "people_delete");
        assert_eq!(
            (op.method.as_str(), op.path.as_str(), op.effect),
            ("DELETE", "/api/v1/people/{id}", Effect::Destructive)
        );
        assert!(op.params.iter().any(|param| param.name == "id"));
    }

    #[test]
    fn reads_every_operation_with_an_id() {
        let ids: Vec<(String, String, String)> = operations(&spec())
            .into_iter()
            .map(|o| (o.id, o.method, o.path))
            .collect();
        let expected = [
            ("people.card_upload", "POST", "/api/v1/people/{id}/card"),
            ("people.get", "GET", "/api/v1/people/{id}"),
            ("people.import", "POST", "/api/v1/people/import"),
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
                json!({"type": "object", "properties": {
                    "caption": {"type": "string"},
                    "files": super::files_schema(&["file".into()])
                }, "required": ["files"]}),
            ),
            (
                "people.import",
                "people_import",
                "",
                json!({"type": "object", "properties": {
                    "body": {"type": "object"},
                    "files": super::files_schema(&["sheets".into()])
                }}),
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
                    body: Some(Payload::Json(json!({"name": "x"}))),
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
                Ok(get("/api/v1/people/7")),
            ),
            (
                "people.get",
                json!({"id": "7", "body": null}),
                Ok(get("/api/v1/people/7")),
            ),
            (
                "people.get",
                json!({"id": "7", "body": {"name": "x"}}),
                Err(OpsError::NoBody {
                    op: "people.get".into(),
                }),
            ),
        ];
        for (id, input, expected) in cases {
            assert_eq!(
                op(id).request(&args(input.clone()), Vec::new()),
                expected,
                "{id} {input}"
            );
        }
    }

    fn form_request(id: &str, input: Value, files: Vec<Part>) -> Result<Option<Payload>, OpsError> {
        op(id).request(&args(input), files).map(|r| r.body)
    }

    fn png(data: &[u8]) -> Part {
        Part::file("file", "me.png", None, data.to_vec())
    }

    #[test]
    fn uploads_take_files_and_text_fields() {
        let photo = op("people.photo_upload");
        let form = photo.form.as_ref().unwrap();
        assert_eq!(form.files, ["file"]);
        assert_eq!(
            form.fields,
            [("caption".to_owned(), json!({"type": "string"}))]
        );
        assert_eq!(op("people.import").form.unwrap().files, ["sheets"]);
        assert_eq!(op("people.get").form, None);
        let cases = [
            (
                json!({"caption": "hi", "files": [{"field": "file", "filename": "me.png", "content_base64": "AAE="}]}),
                Vec::new(),
                Ok(Some(Payload::Form(vec![
                    Part::text("caption", "hi"),
                    png(&[0, 1]),
                ]))),
            ),
            (
                json!({"caption": 5}),
                vec![png(b"x")],
                Ok(Some(Payload::Form(vec![
                    Part::text("caption", "5"),
                    png(b"x"),
                ]))),
            ),
            (
                json!({}),
                Vec::new(),
                Err(OpsError::Missing {
                    name: "files".into(),
                }),
            ),
            (
                json!({"body": {}}),
                Vec::new(),
                Err(OpsError::Missing {
                    name: "files".into(),
                }),
            ),
            (
                json!({"body": {"a": 1}}),
                vec![png(b"x")],
                Err(OpsError::NoBody {
                    op: "people.photo_upload".into(),
                }),
            ),
        ];
        for (input, files, expected) in cases {
            assert_eq!(
                form_request("people.photo_upload", input.clone(), files),
                expected,
                "{input}"
            );
        }
    }

    #[test]
    fn json_or_form_when_an_operation_takes_both() {
        let sheet = Part::file("sheets", "a.csv", Some("text/csv"), b"a,b".to_vec());
        let cases = [
            (
                json!({"body": {"a": 1}}),
                Vec::new(),
                Ok(Some(Payload::Json(json!({"a": 1})))),
            ),
            (
                json!({}),
                Vec::new(),
                Err(OpsError::Missing {
                    name: "body".into(),
                }),
            ),
            (
                json!({}),
                vec![sheet.clone()],
                Ok(Some(Payload::Form(vec![sheet.clone()]))),
            ),
            (json!({"body": {"a": 1}}), vec![sheet], Err(OpsError::Both)),
        ];
        for (input, files, expected) in cases {
            assert_eq!(
                form_request("people.import", input.clone(), files),
                expected,
                "{input}"
            );
        }
        assert_eq!(
            form_request("people.get", json!({"id": "7"}), vec![png(b"x")]),
            Err(OpsError::Unknown {
                name: "files".into()
            })
        );
    }

    #[test]
    fn base64_files_are_checked_and_capped() {
        let invalid = |input: Value| match form_request("people.photo_upload", input, Vec::new()) {
            Err(OpsError::Invalid { name, reason }) => format!("{name}: {reason}"),
            other => panic!("{other:?}"),
        };
        assert_eq!(invalid(json!({"files": {}})), "files: must be an array");
        assert_eq!(
            invalid(json!({"files": [{"field": "file", "filename": "a.png"}]})),
            "files: each file needs field, filename and content_base64"
        );
        assert!(
            invalid(
                json!({"files": [{"field": "file", "filename": "a.png", "content_base64": "%%"}]})
            )
            .starts_with("files: a.png is not base64"),
        );
        let typed = json!({"files": [{"field": "file", "filename": "a", "content_base64": "", "content_type": "image/webp"}]});
        assert_eq!(
            form_request("people.photo_upload", typed, Vec::new()),
            Ok(Some(Payload::Form(vec![Part::file(
                "file",
                "a",
                Some("image/webp"),
                Vec::new()
            )])))
        );
        let file =
            |content: &str| json!({"field": "file", "filename": "a", "content_base64": content});
        let short_of_cap = "A".repeat(MAX_FILES_BYTES / 3 * 4);
        let at_cap = json!({"files": [file(&short_of_cap), file("AA==")]});
        assert!(form_request("people.photo_upload", at_cap, Vec::new()).is_ok());
        let over = json!({"files": [file(&short_of_cap), file("AAA=")]});
        assert_eq!(
            form_request("people.photo_upload", over, Vec::new()),
            Err(OpsError::TooLarge {
                limit: MAX_FILES_BYTES
            })
        );
    }

    #[test]
    fn content_types_come_from_the_extension() {
        let cases = [
            ("a.png", "image/png"),
            ("a.JPG", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.webp", "image/webp"),
            ("a.gif", "image/gif"),
            ("a.pdf", "application/pdf"),
            ("notes.txt", "text/plain"),
            ("README.md", "text/plain"),
            ("b.zip", "application/zip"),
            ("b.tar.gz", "application/gzip"),
            ("b.tgz", "application/gzip"),
            ("png", "application/octet-stream"),
            ("a.bin", "application/octet-stream"),
        ];
        for (name, expected) in cases {
            assert_eq!(guess_type(name), expected, "{name}");
        }
    }

    #[test]
    fn multipart_bodies_quote_names_and_avoid_their_boundary() {
        let parts = [
            Part::text("ti\"tle", "a\r\nb"),
            Part::file("file", "x\ny.png", None, b"omz-form-0".to_vec()),
        ];
        let (kind, body) = multipart(&parts);
        assert_eq!(kind, "multipart/form-data; boundary=omz-form-1");
        assert_eq!(
            String::from_utf8(body).unwrap(),
            "--omz-form-1\r\nContent-Disposition: form-data; name=\"ti%22tle\"\r\n\r\na\r\nb\r\n\
             --omz-form-1\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x y.png\"\r\n\
             Content-Type: image/png\r\n\r\nomz-form-0\r\n--omz-form-1--\r\n"
        );
        assert_eq!(multipart(&[]).1, b"--omz-form-0--\r\n");
    }

    #[test]
    fn text_fields_named_like_a_parameter_stay_parameters() {
        let card = Part::file("file", "c.png", None, b"c".to_vec());
        let request = op("people.card_upload")
            .request(
                &args(json!({"id": "7", "label": "Ann"})),
                vec![card.clone()],
            )
            .unwrap();
        assert_eq!(
            request,
            ApiRequest {
                method: "POST".into(),
                uri: "/api/v1/people/7/card".into(),
                body: Some(Payload::Form(vec![Part::text("label", "Ann"), card])),
            }
        );
        assert_eq!(
            Value::Object(op("people.card_upload").input_schema())["properties"]["id"],
            json!({"type": "string"})
        );
    }

    #[test]
    fn the_files_schema_names_the_expected_fields() {
        let named = super::files_schema(&["file".into(), "cover".into()]);
        assert_eq!(
            named["description"],
            "Files sent as multipart/form-data, at most 25 MiB in all. Fields: file, cover."
        );
        assert_eq!(
            super::files_schema(&[])["description"],
            "Files sent as multipart/form-data, at most 25 MiB in all."
        );
        assert_eq!(named["type"], "array");
        assert_eq!(
            named["items"]["required"],
            json!(["field", "filename", "content_base64"])
        );
    }
}
