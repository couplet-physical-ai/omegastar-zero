use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, PoisonError};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE};
use axum::http::request::Parts;
use axum::http::{HeaderMap, Request, StatusCode};
use omz_core::AppState;
use omz_services::AgentCall;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    JsonObject, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::openapi;
use crate::ops::{
    ApiRequest, Effect, FILES, Operation, OpsError, Part, Payload, decode_files, files_schema,
    multipart, operations,
};

const MAX_RESPONSE: usize = 33_554_432;

const INSTRUCTIONS: &str = "Every tool runs one Omegastar Zero API operation as you, with your own permissions. \
Path and query parameters are top-level arguments and a JSON request body goes in `body`. Uploads take \
`files` [{field, filename, content_base64, content_type?}] plus their text fields as arguments. Lists answer \
{items, next_cursor}; pass next_cursor back as `cursor` for the next page. Call list_modules to see what is \
enabled, and api_request for any path no tool covers.";

/// The tools of one version of the merged API description.
#[derive(Debug)]
pub(crate) struct Catalog {
    hash: u64,
    ops: Vec<Operation>,
    tools: Vec<Tool>,
}

pub(crate) type Cache = Arc<Mutex<Option<Arc<Catalog>>>>;

/// One MCP connection's handler. Clones share the catalog cache.
#[derive(Debug, Clone)]
pub(crate) struct Mcp {
    state: AppState,
    api: Router,
    cache: Cache,
}

enum Call {
    Fixed(ApiRequest),
    Invalid(String),
}

impl Mcp {
    pub(crate) fn new(state: AppState, api: Router, cache: Cache) -> Self {
        Self { state, api, cache }
    }

    /// The catalog for the API as it is now.
    async fn catalog(&self) -> Result<Arc<Catalog>, ErrorData> {
        let spec = serde_json::to_value(openapi(&self.state).await)
            .map_err(|error| ErrorData::internal_error(error.to_string(), None))?;
        Ok(refresh(&self.cache, &spec))
    }

    async fn generated_call(&self, name: &str, args: &JsonObject) -> Result<Call, ErrorData> {
        let catalog = self.catalog().await?;
        let op = catalog
            .ops
            .iter()
            .find(|op| op.tool_name() == name)
            .ok_or_else(|| ErrorData::invalid_params(format!("unknown tool {name}"), None))?;
        Ok(match op.request(args, Vec::new()) {
            Ok(fixed) => Call::Fixed(fixed),
            Err(error) => Call::Invalid(error.to_string()),
        })
    }

    async fn dispatch(&self, parts: Option<&Parts>, request: ApiRequest) -> CallToolResult {
        let headers = parts.map(|p| &p.headers);
        match send(&self.api, headers, request).await {
            Ok((status, value)) if status.is_success() => success(value),
            Ok((status, value)) => api_error(status, value),
            Err(message) => error_text(message),
        }
    }
}

/// The cached catalog when `spec` is unchanged since it was built, else a new one.
fn refresh(cache: &Mutex<Option<Arc<Catalog>>>, spec: &Value) -> Arc<Catalog> {
    let mut hasher = DefaultHasher::new();
    spec.to_string().hash(&mut hasher);
    let hash = hasher.finish();
    let mut cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(catalog) = cache.as_ref().filter(|c| c.hash == hash) {
        return Arc::clone(catalog);
    }
    let ops = operations(spec);
    let mut tools = fixed_tools();
    for op in &ops {
        if tools.iter().all(|t| t.name != op.tool_name()) {
            tools.push(op_tool(op));
        }
    }
    let catalog = Arc::new(Catalog { hash, ops, tools });
    *cache = Some(Arc::clone(&catalog));
    catalog
}

fn fixed_tools() -> Vec<Tool> {
    let empty = || {
        let Value::Object(schema) = json!({"type": "object", "properties": {}}) else {
            return JsonObject::new();
        };
        schema
    };
    let api_request = json!({
        "type": "object",
        "properties": {
            "method": {"type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"]},
            "path": {"type": "string", "description": "Path from the server root, with the query string, e.g. /api/v1/people?search=ann"},
            "body": {"description": "JSON request body; with `files`, an object whose entries are sent as text fields"},
            "files": files_schema(&[])
        },
        "required": ["method", "path"]
    });
    let Value::Object(api_request) = api_request else {
        return Vec::new();
    };
    vec![
        read_only(Tool::new(
            "whoami",
            "Who you are: your account, roles and permissions. Calls GET /api/me.",
            empty(),
        )),
        read_only(Tool::new(
            "list_modules",
            "List the server's modules with whether each is enabled. Calls GET /api/modules.",
            empty(),
        )),
        Tool::new(
            "api_request",
            "Send any request to the Omegastar Zero API as you and get its JSON answer. Use it for paths no other tool covers.",
            api_request,
        ),
    ]
}

fn read_only(mut tool: Tool) -> Tool {
    tool.annotations = Some(ToolAnnotations::new().read_only(true));
    tool
}

fn op_tool(op: &Operation) -> Tool {
    let about = op.about();
    let description = if about.is_empty() {
        format!("{} {}", op.method, op.path)
    } else {
        format!("{about}\n\n{} {}", op.method, op.path)
    };
    let mut tool = Tool::new(op.tool_name(), description, op.input_schema());
    tool.annotations = Some(annotations(op));
    tool
}

/// The MCP hints of an operation. A write leaves `destructiveHint` unset, which clients read as "may be destructive".
fn annotations(op: &Operation) -> ToolAnnotations {
    let hints = ToolAnnotations::new();
    match op.effect {
        Effect::ReadOnly => hints.read_only(true),
        Effect::Destructive => hints
            .read_only(false)
            .destructive(true)
            .idempotent(op.method == "DELETE"),
        Effect::Idempotent => hints.read_only(false).idempotent(true),
        Effect::Write => hints.read_only(false),
    }
}

fn fixed_call(name: &str, args: &JsonObject) -> Option<Call> {
    let get = |uri: &str| {
        Call::Fixed(ApiRequest {
            method: "GET".into(),
            uri: uri.into(),
            body: None,
        })
    };
    match name {
        "whoami" => Some(get("/api/me")),
        "list_modules" => Some(get("/api/modules")),
        "api_request" => Some(raw_request(args)),
        _ => None,
    }
}

fn raw_request(args: &JsonObject) -> Call {
    let text = |key| args.get(key).and_then(Value::as_str);
    match (text("method"), text("path")) {
        (Some(method), Some(path)) if path.starts_with('/') => match raw_body(args) {
            Ok(body) => Call::Fixed(ApiRequest {
                method: method.to_ascii_uppercase(),
                uri: path.to_owned(),
                body,
            }),
            Err(error) => Call::Invalid(error.to_string()),
        },
        (Some(_), Some(_)) => Call::Invalid("`path` must start with /".into()),
        (None, _) | (_, None) => Call::Invalid("`method` and `path` are required".into()),
    }
}

/// `body` as JSON, or with `files` a form of those files and the entries of `body` as text fields.
fn raw_body(args: &JsonObject) -> Result<Option<Payload>, OpsError> {
    let body = args.get("body").filter(|b| !b.is_null());
    let Some(files) = args.get(FILES).filter(|f| !f.is_null()) else {
        return Ok(body.cloned().map(Payload::Json));
    };
    let mut parts: Vec<Part> = match body {
        None => Vec::new(),
        Some(Value::Object(fields)) => fields
            .iter()
            .map(|(name, value)| match value {
                Value::String(text) => Part::text(name, text),
                Value::Null
                | Value::Bool(_)
                | Value::Number(_)
                | Value::Array(_)
                | Value::Object(_) => Part::text(name, &value.to_string()),
            })
            .collect(),
        Some(_) => {
            return Err(OpsError::Invalid {
                name: "body".into(),
                reason: "must be an object of text fields when `files` is given".into(),
            });
        }
    };
    parts.extend(decode_files(files)?);
    Ok(Some(Payload::Form(parts)))
}

async fn send(
    api: &Router,
    headers: Option<&HeaderMap>,
    request: ApiRequest,
) -> Result<(StatusCode, Value), String> {
    let mut builder = Request::builder()
        .method(request.method.as_str())
        .uri(request.uri.as_str());
    for name in [AUTHORIZATION, COOKIE] {
        if let Some(value) = headers.and_then(|h| h.get(&name)) {
            builder = builder.header(name, value);
        }
    }
    let body = match &request.body {
        Some(Payload::Json(body)) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        Some(Payload::Form(parts)) => {
            let (kind, bytes) = multipart(parts);
            builder = builder.header(CONTENT_TYPE, kind);
            Body::from(bytes)
        }
        None => Body::empty(),
    };
    let mut http = builder.body(body).map_err(|error| error.to_string())?;
    http.extensions_mut().insert(AgentCall);
    let Ok(response) = api.clone().oneshot(http).await;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), MAX_RESPONSE)
        .await
        .map_err(|error| error.to_string())?;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_parse| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    Ok((status, value))
}

fn success(value: Value) -> CallToolResult {
    if value.is_object() {
        CallToolResult::structured(value)
    } else {
        CallToolResult::success(vec![ContentBlock::text(value.to_string())])
    }
}

/// The API's error as a tool error whose text names the code and the hint.
fn api_error(status: StatusCode, value: Value) -> CallToolResult {
    let field = |key| {
        value
            .pointer(&format!("/error/{key}"))
            .and_then(Value::as_str)
    };
    let text = match (field("code"), field("message")) {
        (Some(code), Some(message)) => {
            let hint = field("hint")
                .map(|h| format!("\nHint: {h}"))
                .unwrap_or_default();
            format!("{} {code}: {message}{hint}", status.as_u16())
        }
        (None, _) | (_, None) => format!("{} {value}", status.as_u16()),
    };
    let mut result = if value.is_object() {
        CallToolResult::structured_error(value)
    } else {
        CallToolResult::error(Vec::new())
    };
    result.content = vec![ContentBlock::text(text)];
    result
}

fn error_text(message: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(message)])
}

impl ServerHandler for Mcp {
    fn get_info(&self) -> ServerConfig {
        let capabilities = ServerCapabilities::builder()
            .enable_tools()
            .enable_tool_list_changed()
            .build();
        ServerConfig::new(capabilities)
            .with_server_info(Implementation::new(
                "omegastar-zero",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let catalog = self.catalog().await?;
        Ok(ListToolsResult::with_all_items(catalog.tools.clone()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let args = request.arguments.unwrap_or_default();
        let parts = context.extensions.get::<Parts>();
        let call = match fixed_call(&request.name, &args) {
            Some(call) => call,
            None => self.generated_call(&request.name, &args).await?,
        };
        let result = match call {
            Call::Fixed(fixed) => self.dispatch(parts, fixed).await,
            Call::Invalid(message) => error_text(message),
        };
        Ok(result.into())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use serde_json::{Value, json};

    use super::{annotations, raw_body, refresh};
    use crate::ops::operations;
    use crate::ops::{OpsError, Part, Payload};

    fn spec(ids: &[&str]) -> Value {
        let paths: serde_json::Map<String, Value> = ids
            .iter()
            .map(|id| (format!("/{id}"), json!({"get": {"operationId": id}})))
            .collect();
        json!({ "paths": paths })
    }

    fn names(catalog: &super::Catalog) -> Vec<&str> {
        catalog.tools.iter().map(|t| t.name.as_ref()).collect()
    }

    #[test]
    fn catalog_is_rebuilt_only_when_the_spec_changes() {
        let cache = Mutex::default();
        let first = refresh(&cache, &spec(&["a.list"]));
        assert_eq!(
            names(&first),
            ["whoami", "list_modules", "api_request", "a_list"]
        );
        assert!(Arc::ptr_eq(&first, &refresh(&cache, &spec(&["a.list"]))));
        let second = refresh(&cache, &spec(&["a.list", "b.get"]));
        assert_eq!(
            names(&second),
            ["whoami", "list_modules", "api_request", "a_list", "b_get"]
        );
        assert_eq!(second.ops.len(), 2);
    }

    #[test]
    fn fixed_tools_win_over_operations_with_the_same_name() {
        let catalog = refresh(&Mutex::default(), &spec(&["whoami", "c.get"]));
        assert_eq!(
            names(&catalog),
            ["whoami", "list_modules", "api_request", "c_get"]
        );
        assert_eq!(
            catalog.tools[0]
                .description
                .as_deref()
                .map(|d| d.starts_with("Who you are")),
            Some(true)
        );
    }

    /// Operation id, then the read-only, destructive and idempotent hints.
    type Hints = (String, Option<bool>, Option<bool>, Option<bool>);

    #[test]
    fn tools_carry_read_only_destructive_and_idempotent_hints() {
        let spec = json!({"paths": {
            "/a": {
                "get": {"operationId": "a.list"},
                "post": {"operationId": "a.create"},
                "put": {"operationId": "a.set"},
                "delete": {"operationId": "a.delete"}
            },
            "/a/check": {"post": {"operationId": "a.check", "x-omz-read-only": true}},
            "/a/reset": {"post": {"operationId": "a.reset", "x-omz-destructive": true}},
            "/a/odd": {"get": {"operationId": "a.odd", "x-omz-destructive": true, "x-omz-read-only": true}}
        }});
        let hints: Vec<Hints> = operations(&spec)
            .iter()
            .map(|op| {
                let a = annotations(op);
                (
                    op.id.clone(),
                    a.read_only_hint,
                    a.destructive_hint,
                    a.idempotent_hint,
                )
            })
            .collect();
        let expected = [
            ("a.check", Some(true), None, None),
            ("a.create", Some(false), None, None),
            ("a.delete", Some(false), Some(true), Some(true)),
            ("a.list", Some(true), None, None),
            ("a.odd", Some(false), Some(true), Some(false)),
            ("a.reset", Some(false), Some(true), Some(false)),
            ("a.set", Some(false), None, Some(true)),
        ]
        .map(|(id, r, d, i)| (id.to_owned(), r, d, i));
        assert_eq!(hints, expected);
        let catalog = refresh(&Mutex::default(), &spec);
        let tool = catalog.tools.iter().find(|t| t.name == "a_delete").unwrap();
        assert_eq!(
            tool.annotations.as_ref().and_then(|a| a.destructive_hint),
            Some(true)
        );
    }

    fn args(value: Value) -> serde_json::Map<String, Value> {
        let Value::Object(map) = value else {
            panic!("arguments are an object")
        };
        map
    }

    #[test]
    fn raw_bodies_are_json_or_a_form_of_files_and_text_fields() {
        let file = json!([{"field": "f", "filename": "a.txt", "content_base64": "aGk="}]);
        let hi = Part::file("f", "a.txt", None, b"hi".to_vec());
        assert_eq!(
            raw_body(&args(json!({"body": [1]}))),
            Ok(Some(Payload::Json(json!([1]))))
        );
        assert_eq!(raw_body(&args(json!({"body": null}))), Ok(None));
        assert_eq!(
            raw_body(&args(json!({"files": file}))),
            Ok(Some(Payload::Form(vec![hi.clone()])))
        );
        assert_eq!(
            raw_body(&args(
                json!({"files": file, "body": {"title": "Notes", "pinned": true}})
            )),
            Ok(Some(Payload::Form(vec![
                Part::text("pinned", "true"),
                Part::text("title", "Notes"),
                hi
            ])))
        );
        assert!(matches!(
            raw_body(&args(json!({"files": file, "body": "x"}))),
            Err(OpsError::Invalid { name, .. }) if name == "body"
        ));
        assert!(matches!(
            raw_body(&args(json!({"files": "x"}))),
            Err(OpsError::Invalid { name, .. }) if name == "files"
        ));
    }
}
