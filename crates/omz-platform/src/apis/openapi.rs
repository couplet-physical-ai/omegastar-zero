use omz_core::Result;
use serde_json::{Map, Value, json};
use utoipa::openapi::OpenApi;

use super::describe::{pascal, rules};
use super::spec::{ApiSpec, Class, Field, FieldKind};

/// The `OpenAPI` 3.1 document of the generated `/api/v1/x/<slug>` routes of `apis`.
pub(crate) fn document<'a>(
    apis: impl IntoIterator<Item = (&'a str, &'a ApiSpec)>,
) -> Result<OpenApi> {
    let mut paths = Map::new();
    let mut schemas = Map::new();
    for (slug, spec) in apis {
        let name = format!("X{}", pascal(slug));
        schemas.insert(name.clone(), item_schema(spec));
        schemas.insert(format!("{name}New"), new_schema(spec));
        schemas.insert(format!("{name}Patch"), patch_schema(spec));
        let ops = Ops {
            slug,
            spec,
            name: &name,
            rules: rules_text(spec),
        };
        let base = format!("/api/v1/x/{slug}");
        paths.insert(base.clone(), ops.collection());
        paths.insert(format!("{base}/{{id}}"), ops.record());
        paths.insert(format!("{base}/_query"), ops.query());
        paths.insert(format!("{base}/_batch"), ops.batch());
    }
    let doc = json!({
        "openapi": "3.1.0",
        "info": {"title": "Omegastar Zero config APIs", "version": env!("CARGO_PKG_VERSION")},
        "paths": paths,
        "components": {"schemas": schemas},
    });
    Ok(serde_json::from_value(doc)?)
}

/// `base` with the `Some` entries of `extra` added.
fn with<const N: usize>(mut base: Value, extra: [(&str, Option<Value>); N]) -> Value {
    if let Value::Object(map) = &mut base {
        for (key, value) in extra {
            if let Some(value) = value {
                map.insert(key.to_owned(), value);
            }
        }
    }
    base
}

/// The JSON Schema of a field kind's values.
pub(crate) fn kind_schema(kind: &FieldKind) -> Value {
    match kind {
        FieldKind::String { max, sequence } => with(
            json!({"type": "string"}),
            [
                ("maxLength", max.map(Value::from)),
                ("readOnly", sequence.as_ref().map(|_| Value::Bool(true))),
            ],
        ),
        FieldKind::Text { max } => with(
            json!({"type": "string"}),
            [("maxLength", max.map(Value::from))],
        ),
        FieldKind::Integer { min, max } => with(
            json!({"type": "integer", "format": "int64"}),
            [
                ("minimum", min.map(Value::from)),
                ("maximum", max.map(Value::from)),
            ],
        ),
        FieldKind::Number { min, max } => with(
            json!({"type": "number"}),
            [
                ("minimum", min.map(Value::from)),
                ("maximum", max.map(Value::from)),
            ],
        ),
        FieldKind::Boolean => json!({"type": "boolean"}),
        FieldKind::Date => json!({"type": "string", "format": "date"}),
        FieldKind::Datetime => json!({"type": "string", "format": "date-time"}),
        FieldKind::Enum { values } => json!({"type": "string", "enum": values}),
        FieldKind::Ref { to } => {
            json!({"type": "string", "format": "uuid", "description": format!("The id of a {to} record.")})
        }
        FieldKind::Person => {
            json!({"type": "string", "format": "uuid", "description": "The id of a person."})
        }
        FieldKind::Json => any(),
        FieldKind::Array { items } => json!({"type": "array", "items": kind_schema(items)}),
    }
}

/// Any JSON value.
fn any() -> Value {
    json!({"type": ["object", "array", "string", "number", "boolean", "null"]})
}

/// Whether a schema also takes `null`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Null {
    Allowed,
    Refused,
}

impl Null {
    /// Optional fields take `null`; required ones never do.
    fn of(field: &Field) -> Self {
        if field.required {
            Self::Refused
        } else {
            Self::Allowed
        }
    }
}

fn field_schema(field: &Field, null: Null) -> Value {
    let about: Vec<&str> = [field.title.as_deref(), field.description.as_deref()]
        .into_iter()
        .flatten()
        .collect();
    let mut schema = with(
        kind_schema(&field.kind),
        [(
            "description",
            (!about.is_empty()).then(|| Value::from(about.join(" — "))),
        )],
    );
    if null == Null::Allowed
        && let Value::Object(map) = &mut schema
        && let Some(Value::String(kind)) = map.get("type")
    {
        let kind = json!([kind, "null"]);
        map.insert("type".into(), kind);
    }
    schema
}

fn object(properties: Map<String, Value>, required: Vec<String>) -> Value {
    let mut map = Map::new();
    map.insert("type".into(), Value::from("object"));
    map.insert("properties".into(), Value::Object(properties));
    map.insert("required".into(), Value::from(required));
    Value::Object(map)
}

fn item_schema(spec: &ApiSpec) -> Value {
    let mut properties = Map::new();
    properties.insert("id".into(), json!({"type": "string", "format": "uuid"}));
    properties.insert(
        "created_at".into(),
        json!({"type": "string", "format": "date-time"}),
    );
    properties.insert(
        "updated_at".into(),
        json!({"type": "string", "format": "date-time"}),
    );
    properties.insert(
        "created_by".into(),
        json!({"type": ["string", "null"], "format": "uuid"}),
    );
    properties.insert(
        "updated_by".into(),
        json!({"type": ["string", "null"], "format": "uuid"}),
    );
    let mut required: Vec<String> = properties.keys().cloned().collect();
    for (name, field) in &spec.fields {
        properties.insert(name.clone(), field_schema(field, Null::of(field)));
        required.push(name.clone());
    }
    let description = format!("{} — {}", spec.title, spec.description);
    with(
        object(properties, required),
        [("description", Some(Value::from(description)))],
    )
}

fn writable(spec: &ApiSpec) -> impl Iterator<Item = (&String, &Field)> {
    spec.fields
        .iter()
        .filter(|(_, f)| f.kind.sequence().is_none())
}

fn new_schema(spec: &ApiSpec) -> Value {
    let mut properties = Map::new();
    properties.insert(
        "id".into(),
        json!({"type": "string", "format": "uuid", "description": "A version 7 UUID; the server picks one when absent."}),
    );
    let mut required = Vec::new();
    for (name, field) in writable(spec) {
        properties.insert(name.clone(), field_schema(field, Null::Refused));
        if field.required && field.default.is_none() {
            required.push(name.clone());
        }
    }
    object(properties, required)
}

fn patch_schema(spec: &ApiSpec) -> Value {
    let properties = writable(spec)
        .map(|(name, field)| (name.clone(), field_schema(field, Null::of(field))))
        .collect();
    object(properties, Vec::new())
}

fn rules_text(spec: &ApiSpec) -> String {
    let rules = rules(spec);
    if rules.is_empty() {
        rules
    } else {
        format!("Rules: {rules}.")
    }
}

fn refer(name: &str) -> Value {
    json!({"$ref": format!("#/components/schemas/{name}")})
}

fn body(schema: &Value) -> Value {
    json!({"required": true, "content": {"application/json": {"schema": schema}}})
}

fn answer(description: &str, schema: &Value) -> Value {
    json!({"description": description, "content": {"application/json": {"schema": schema}}})
}

const ERROR: &str = "Error: {\"error\": {\"code\", \"message\", \"hint\"}}";

/// The operations of one API.
struct Ops<'a> {
    slug: &'a str,
    spec: &'a ApiSpec,
    name: &'a str,
    rules: String,
}

impl Ops<'_> {
    fn operation(
        &self,
        verb: &str,
        summary: &str,
        description: &str,
        (status, response): (&str, Value),
    ) -> Value {
        let slug = self.slug;
        let mut responses = Map::new();
        responses.insert(status.to_owned(), response);
        responses.insert("default".into(), json!({"description": ERROR}));
        json!({
            "operationId": format!("x.{slug}.{verb}"),
            "tags": [format!("x.{slug}")],
            "summary": summary,
            "description": description,
            "responses": responses,
        })
    }

    fn page(&self) -> Value {
        json!({
            "type": "object",
            "properties": {"items": {"type": "array", "items": refer(self.name)}, "next_cursor": {"type": ["string", "null"]}},
            "required": ["items", "next_cursor"],
        })
    }

    fn collection(&self) -> Value {
        let title = &self.spec.title;
        let list = self.operation(
            "list",
            &format!("List {title} records"),
            &list_help(self.spec),
            ("200", answer("A page of records", &self.page())),
        );
        let create = self.operation(
            "create",
            &format!("Create a {title} record"),
            &self.rules,
            ("201", answer("The new record", &refer(self.name))),
        );
        json!({
            "get": with(list, [("parameters", Some(list_parameters(self.spec)))]),
            "post": with(create, [("requestBody", Some(body(&refer(&format!("{}New", self.name)))))]),
        })
    }

    fn record(&self) -> Value {
        let title = &self.spec.title;
        let rules = &self.spec.rules;
        let record = refer(self.name);
        let get = self.operation(
            "get",
            &format!("Get one {title} record"),
            "",
            ("200", answer("The record", &record)),
        );
        let update = (!rules.append_only).then(|| {
            let help = format!(
                "Sets the given fields; null clears an optional one. {}",
                self.rules
            );
            let update = self.operation(
                "update",
                &format!("Update a {title} record"),
                &help,
                ("200", answer("The record", &record)),
            );
            with(
                update,
                [(
                    "requestBody",
                    Some(body(&refer(&format!("{}Patch", self.name)))),
                )],
            )
        });
        let delete = (!rules.append_only && !rules.no_delete).then(|| {
            self.operation(
                "delete",
                &format!("Delete a {title} record"),
                &self.rules,
                ("204", json!({"description": "Deleted"})),
            )
        });
        let id = json!([{"name": "id", "in": "path", "required": true, "schema": {"type": "string", "format": "uuid"}}]);
        with(
            json!({"parameters": id, "get": get}),
            [("patch", update), ("delete", delete)],
        )
    }

    fn query(&self) -> Value {
        let query = self.operation(
            "query",
            &format!("Query {} records", self.spec.title),
            "Conditions are ANDed; the page continues with next_cursor.",
            ("200", answer("A page of records", &self.page())),
        );
        json!({"post": with(query, [("requestBody", Some(body(&query_schema())))])})
    }

    fn batch(&self) -> Value {
        let help = format!(
            "Runs 1-100 ops in one transaction: all succeed or none does. {}",
            self.rules
        );
        let batch = self.operation(
            "batch",
            &format!("Write many {} records at once", self.spec.title),
            &help,
            (
                "200",
                answer("One result per op", &batch_result_schema(self.name)),
            ),
        );
        json!({"post": with(batch, [("requestBody", Some(body(&batch_schema(self.name))))])})
    }
}

fn filterable(spec: &ApiSpec) -> impl Iterator<Item = (&String, &Field)> {
    spec.fields
        .iter()
        .filter(|(_, f)| f.kind.class() != Class::Json)
}

fn list_help(spec: &ApiSpec) -> String {
    let filters: Vec<&str> = filterable(spec).map(|(name, _)| name.as_str()).collect();
    format!(
        "Newest first. Filter by equality with ?<field>=<value> on {}; sort with ?sort=<field> or ?sort=-<field>; search text with ?q=.",
        filters.join(", ")
    )
}

fn list_parameters(spec: &ApiSpec) -> Value {
    let fixed = [
        json!({"name": "limit", "in": "query", "required": false, "schema": {"type": "integer", "minimum": 1, "maximum": 200}}),
        json!({"name": "cursor", "in": "query", "required": false, "schema": {"type": "string"}}),
        json!({"name": "sort", "in": "query", "required": false, "schema": {"type": "string"}, "description": "A field, or -field for descending."}),
        json!({"name": "q", "in": "query", "required": false, "schema": {"type": "string"}, "description": "Case-insensitive text search."}),
    ];
    let filters = filterable(spec).map(|(name, field)| json!({"name": name, "in": "query", "required": false, "schema": kind_schema(&field.kind)}));
    Value::Array(fixed.into_iter().chain(filters).collect())
}

fn query_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "where": {"type": "array", "items": {
                "type": "object",
                "properties": {
                    "field": {"type": "string"},
                    "op": {"type": "string", "enum": ["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "starts_with", "is_null", "not_null"]},
                    "value": with(any(), [("description", Some(Value::from("The operand; an array for in.")))])
                },
                "required": ["field", "op"]
            }},
            "q": {"type": "string"},
            "sort": {"type": "string"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 200},
            "cursor": {"type": "string"}
        }
    })
}

fn batch_schema(name: &str) -> Value {
    let expect =
        json!({"type": "object", "description": "Field values the stored record must have."});
    let create = json!({"type": "object", "required": ["op", "data"], "properties": {
        "op": {"type": "string", "enum": ["create"]}, "data": refer(&format!("{name}New")), "ref": {"type": "string"}}});
    let update = json!({"type": "object", "required": ["op", "id", "patch"], "properties": {
        "op": {"type": "string", "enum": ["update"]}, "id": {"type": "string"}, "patch": refer(&format!("{name}Patch")), "expect": expect}});
    let delete = json!({"type": "object", "required": ["op", "id"], "properties": {
        "op": {"type": "string", "enum": ["delete"]}, "id": {"type": "string"}, "expect": expect}});
    json!({
        "type": "object",
        "properties": {
            "note": {"type": "string"},
            "ops": {"type": "array", "minItems": 1, "maxItems": 100, "items": {"oneOf": [create, update, delete]}}
        },
        "required": ["ops"]
    })
}

fn batch_result_schema(name: &str) -> Value {
    json!({
        "type": "object",
        "properties": {"results": {"type": "array", "items": {
            "type": "object",
            "properties": {"op": {"type": "string"}, "item": {"oneOf": [refer(name), {"type": "null"}]}},
            "required": ["op", "item"]
        }}},
        "required": ["results"]
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::document;
    use crate::apis::spec::ApiSpec;

    fn spec(rules: &Value) -> ApiSpec {
        serde_json::from_value(json!({
            "title": "Parts",
            "fields": {
                "code": {"type": "string", "max": 20, "sequence": {"format": "P-{n}"}},
                "name": {"type": "string", "required": true, "title": "Name"},
                "qty": {"type": "integer", "min": 0, "max": 9, "required": true, "default": 0},
                "weight": {"type": "number", "min": 0.5, "max": 2.5},
                "kind": {"type": "enum", "values": ["a", "b"]},
                "parent": {"type": "ref", "to": "parts"},
                "owner": {"type": "person"},
                "when": {"type": "datetime"},
                "day": {"type": "date"},
                "ok": {"type": "boolean"},
                "notes": {"type": "text", "max": 9},
                "data": {"type": "json"},
                "tags": {"type": "array", "items": {"type": "string"}}
            },
            "rules": rules
        }))
        .unwrap()
    }

    fn doc(rules: &Value) -> Value {
        let spec = spec(rules);
        serde_json::to_value(document([("parts", &spec)]).unwrap()).unwrap()
    }

    fn schema_at<'a>(doc: &'a Value, path: &str, method: &str, at: &str) -> &'a Value {
        let op = &doc["paths"][path][method];
        let place = if at == "body" {
            &op["requestBody"]
        } else {
            &op["responses"][at]
        };
        &place["content"]["application/json"]["schema"]
    }

    #[test]
    fn bodies_and_answers_name_their_schemas() {
        let doc = doc(&json!({}));
        let (all, one) = ("/api/v1/x/parts", "/api/v1/x/parts/{id}");
        let item = json!({"$ref": "#/components/schemas/XParts"});
        assert_eq!(
            schema_at(&doc, all, "post", "body"),
            &json!({"$ref": "#/components/schemas/XPartsNew"})
        );
        assert_eq!(
            doc["paths"][all]["post"]["requestBody"]["required"],
            json!(true)
        );
        assert_eq!(
            schema_at(&doc, one, "patch", "body"),
            &json!({"$ref": "#/components/schemas/XPartsPatch"})
        );
        assert_eq!(schema_at(&doc, one, "get", "200"), &item);
        let page = schema_at(&doc, all, "get", "200");
        assert_eq!(
            (&page["properties"]["items"]["items"], &page["required"]),
            (&item, &json!(["items", "next_cursor"]))
        );
        assert_eq!(
            schema_at(&doc, "/api/v1/x/parts/_query", "post", "200"),
            page
        );
        let query = schema_at(&doc, "/api/v1/x/parts/_query", "post", "body");
        assert_eq!(
            query["properties"]["where"]["items"]["required"],
            json!(["field", "op"])
        );
        assert_eq!(query["properties"]["limit"]["maximum"], json!(200));
        let batch = schema_at(&doc, "/api/v1/x/parts/_batch", "post", "body");
        let kinds = batch["properties"]["ops"]["items"]["oneOf"]
            .as_array()
            .unwrap();
        let ops: Vec<&Value> = kinds
            .iter()
            .map(|k| &k["properties"]["op"]["enum"][0])
            .collect();
        assert_eq!(ops, [&json!("create"), &json!("update"), &json!("delete")]);
        assert_eq!(
            kinds[0]["properties"]["data"],
            json!({"$ref": "#/components/schemas/XPartsNew"})
        );
        assert_eq!(batch["required"], json!(["ops"]));
        let results = schema_at(&doc, "/api/v1/x/parts/_batch", "post", "200");
        let result = &results["properties"]["results"]["items"];
        assert_eq!(
            result["properties"]["item"]["oneOf"],
            json!([item, {"type": "null"}])
        );
        assert_eq!(results["required"], json!(["results"]));
    }

    #[test]
    fn every_route_has_an_operation_id() {
        let doc = doc(&json!({}));
        let ids: Vec<&str> = [
            ("/api/v1/x/parts", "get"),
            ("/api/v1/x/parts", "post"),
            ("/api/v1/x/parts/{id}", "get"),
            ("/api/v1/x/parts/{id}", "patch"),
            ("/api/v1/x/parts/{id}", "delete"),
            ("/api/v1/x/parts/_query", "post"),
            ("/api/v1/x/parts/_batch", "post"),
        ]
        .iter()
        .map(|(path, method)| doc["paths"][path][method]["operationId"].as_str().unwrap())
        .collect();
        assert_eq!(
            ids,
            [
                "x.parts.list",
                "x.parts.create",
                "x.parts.get",
                "x.parts.update",
                "x.parts.delete",
                "x.parts.query",
                "x.parts.batch"
            ]
        );
        assert_eq!(
            doc["paths"]["/api/v1/x/parts"]["get"]["tags"],
            json!(["x.parts"])
        );
    }

    #[test]
    fn rules_remove_the_routes_they_forbid() {
        let doc = doc(&json!({"no_delete": true}));
        let one = &doc["paths"]["/api/v1/x/parts/{id}"];
        assert!(one.get("delete").is_none());
        assert!(
            one["patch"]["description"]
                .as_str()
                .unwrap()
                .contains("records are never deleted")
        );
        let frozen = doc_of_append_only();
        assert!(frozen.get("patch").is_none() && frozen.get("delete").is_none());
        assert!(frozen.get("get").is_some());
    }

    fn doc_of_append_only() -> Value {
        doc(&json!({"append_only": true}))["paths"]["/api/v1/x/parts/{id}"].clone()
    }

    #[test]
    fn item_schemas_carry_types_limits_and_nullability() {
        let doc = doc(&json!({}));
        let item = &doc["components"]["schemas"]["XParts"];
        let p = &item["properties"];
        let cases = [
            (
                "code",
                json!({"type": ["string", "null"], "maxLength": 20, "readOnly": true}),
            ),
            ("name", json!({"type": "string", "description": "Name"})),
            (
                "qty",
                json!({"type": "integer", "format": "int64", "minimum": 0, "maximum": 9}),
            ),
            (
                "weight",
                json!({"type": ["number", "null"], "minimum": 0.5, "maximum": 2.5}),
            ),
            (
                "kind",
                json!({"type": ["string", "null"], "enum": ["a", "b"]}),
            ),
            (
                "owner",
                json!({"type": ["string", "null"], "format": "uuid", "description": "The id of a person."}),
            ),
            (
                "when",
                json!({"type": ["string", "null"], "format": "date-time"}),
            ),
            ("day", json!({"type": ["string", "null"], "format": "date"})),
            ("ok", json!({"type": ["boolean", "null"]})),
            ("notes", json!({"type": ["string", "null"], "maxLength": 9})),
            (
                "data",
                json!({"type": ["object", "array", "string", "number", "boolean", "null"]}),
            ),
            (
                "tags",
                json!({"type": ["array", "null"], "items": {"type": "string"}}),
            ),
        ];
        for (field, schema) in cases {
            assert_eq!(p[field], schema, "{field}");
        }
        assert_eq!(p["parent"]["format"], json!("uuid"));
        assert!(item["required"].as_array().unwrap().contains(&json!("id")));
    }

    #[test]
    fn bodies_leave_out_sequences_and_require_what_has_no_default() {
        let doc = doc(&json!({}));
        let new = &doc["components"]["schemas"]["XPartsNew"];
        assert_eq!(new["required"], json!(["name"]));
        assert!(new["properties"].get("code").is_none());
        assert_eq!(new["properties"]["kind"]["type"], json!("string"));
        let patch = &doc["components"]["schemas"]["XPartsPatch"];
        assert!(patch["required"].as_array().is_none_or(Vec::is_empty));
        assert!(patch["properties"].get("code").is_none());
        assert_eq!(
            patch["properties"]["kind"]["type"],
            json!(["string", "null"])
        );
        assert_eq!(patch["properties"]["qty"]["type"], json!("integer"));
    }

    #[test]
    fn lists_take_a_filter_per_scalar_field() {
        let doc = doc(&json!({}));
        let names: Vec<&str> = doc["paths"]["/api/v1/x/parts"]["get"]["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap())
            .collect();
        assert!(names.starts_with(&["limit", "cursor", "sort", "q"]));
        assert!(names.contains(&"qty") && names.contains(&"when"));
        assert!(!names.contains(&"data") && !names.contains(&"tags"));
        let help = doc["paths"]["/api/v1/x/parts"]["get"]["description"]
            .as_str()
            .unwrap();
        assert!(help.contains("qty") && !help.contains("tags"), "{help}");
    }
}
