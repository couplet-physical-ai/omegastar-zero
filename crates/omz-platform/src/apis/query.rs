use std::collections::BTreeMap;

use omz_core::{Error, ListQuery, Page, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use super::spec::{ApiSpec, Class, quote, table};
use super::values::{Bad, check_class, parse_text};

const MAX_IN: usize = 100;
/// Query-string keys of a list that are not field filters.
const RESERVED: [&str; 4] = ["limit", "cursor", "sort", "q"];

/// `POST /api/v1/x/<slug>/_query`: conditions that must all hold, text search, sort and a keyset page.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct QueryBody {
    #[serde(default, rename = "where")]
    pub conditions: Vec<Condition>,
    /// Case-insensitive substring over the API's search fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub q: Option<String>,
    /// A field, or `-field` for descending; newest first by default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    pub field: String,
    pub op: Op,
    /// The operand; an array for `in`, absent for `is_null` and `not_null`.
    #[serde(default)]
    pub value: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
    In,
    Contains,
    StartsWith,
    IsNull,
    NotNull,
}

/// SQL text and its parameters; every parameter is bound as `jsonb` and cast in the text.
#[derive(Debug, Default)]
pub(crate) struct Sql {
    pub(crate) text: String,
    pub(crate) binds: Vec<Value>,
}

impl Sql {
    fn bind(&mut self, value: Value) -> String {
        self.binds.push(value);
        format!("${}", self.binds.len())
    }

    pub(crate) fn cast(&mut self, class: Class, value: Value) -> String {
        let param = self.bind(value);
        match class {
            Class::Json => format!("{param}::jsonb"),
            Class::Text
            | Class::Int
            | Class::Num
            | Class::Bool
            | Class::Date
            | Class::Time
            | Class::Uuid => format!("({param}::jsonb #>> '{{}}')::{}", class.pg()),
        }
    }
}

/// The class of a column of the API's table: a field or a meta column.
pub(crate) fn column_class(spec: &ApiSpec, name: &str) -> Option<Class> {
    spec.fields
        .get(name)
        .map(|field| field.kind.class())
        .or_else(|| Class::of_meta(name))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Sort {
    pub(crate) column: String,
    pub(crate) class: Class,
    pub(crate) descending: bool,
}

fn sort(spec: &ApiSpec, given: Option<&str>) -> Result<Sort, Bad> {
    let given = given.unwrap_or("-id");
    let (name, descending) = given
        .strip_prefix('-')
        .map_or((given, false), |name| (name, true));
    match column_class(spec, name) {
        Some(class) if class != Class::Json => Ok(Sort {
            column: name.to_owned(),
            class,
            descending,
        }),
        Some(_) | None => Err(Bad::at(
            "sort",
            "must name a field that is not json or array, optionally prefixed with -",
        )),
    }
}

/// `t."field" <op> <operand>` for one condition.
pub(crate) fn condition(
    spec: &ApiSpec,
    sql: &mut Sql,
    path: &str,
    cond: &Condition,
) -> Result<String, Bad> {
    let class = column_class(spec, &cond.field)
        .ok_or_else(|| Bad::at(&format!("{path}.field"), "is not a field of this API"))?;
    let column = format!("t.{}", quote(&cond.field));
    let at = format!("{path}.value");
    let operand = |sql: &mut Sql| -> Result<String, Bad> {
        let value = check_class(&at, class, &cond.value)?;
        Ok(sql.cast(class, value))
    };
    let compare = |sql: &mut Sql, op: &str| -> Result<String, Bad> {
        if class == Class::Json {
            return Err(Bad::at(
                path,
                "json and array fields take eq, contains, is_null or not_null",
            ));
        }
        Ok(format!("{column} {op} {}", operand(sql)?))
    };
    match (cond.op, class) {
        (Op::Eq, _) => Ok(format!("{column} = {}", operand(sql)?)),
        (Op::Ne, _) => Ok(format!("{column} IS DISTINCT FROM {}", operand(sql)?)),
        (Op::Lt, _) => compare(sql, "<"),
        (Op::Lte, _) => compare(sql, "<="),
        (Op::Gt, _) => compare(sql, ">"),
        (Op::Gte, _) => compare(sql, ">="),
        (Op::In, _) => any_of(sql, &column, class, &at, &cond.value),
        (Op::Contains, Class::Text) => {
            let needle = operand(sql)?;
            Ok(format!("strpos(lower({column}), lower({needle})) > 0"))
        }
        (Op::Contains, Class::Json) => Ok(format!("{column} @> {}", operand(sql)?)),
        (Op::StartsWith, Class::Text) => Ok(format!("starts_with({column}, {})", operand(sql)?)),
        (Op::IsNull, _) => Ok(format!("{column} IS NULL")),
        (Op::NotNull, _) => Ok(format!("{column} IS NOT NULL")),
        (Op::Contains | Op::StartsWith, _) => Err(Bad::at(
            &format!("{path}.op"),
            "contains and starts_with take string, text or enum fields (contains also json)",
        )),
    }
}

fn any_of(
    sql: &mut Sql,
    column: &str,
    class: Class,
    at: &str,
    value: &Value,
) -> Result<String, Bad> {
    let list = value
        .as_array()
        .filter(|list| (1..=MAX_IN).contains(&list.len()))
        .ok_or_else(|| Bad::at(at, "must be an array of 1-100 values"))?;
    let checked: Result<Vec<Value>, Bad> = list
        .iter()
        .enumerate()
        .map(|(i, item)| check_class(&format!("{at}[{i}]"), class, item))
        .collect();
    let param = sql.bind(Value::Array(checked?));
    let element = match class {
        Class::Json => "x".to_owned(),
        Class::Text
        | Class::Int
        | Class::Num
        | Class::Bool
        | Class::Date
        | Class::Time
        | Class::Uuid => format!("(x #>> '{{}}')::{}", class.pg()),
    };
    Ok(format!(
        "{column} = ANY(ARRAY(SELECT {element} FROM jsonb_array_elements({param}::jsonb) x))"
    ))
}

fn search(spec: &ApiSpec, sql: &mut Sql, q: &str) -> Result<String, Bad> {
    let fields: Vec<&String> = if spec.search.is_empty() {
        spec.fields
            .iter()
            .filter(|(_, f)| f.kind.class() == Class::Text)
            .map(|(name, _)| name)
            .collect()
    } else {
        spec.search.iter().collect()
    };
    if fields.is_empty() {
        return Err(Bad::at("q", "this API has no text fields to search"));
    }
    let needle = sql.bind(Value::String(q.to_lowercase()));
    let any: Vec<String> = fields
        .iter()
        .map(|name| {
            format!(
                "strpos(lower(coalesce(t.{}, '')), {needle}::jsonb #>> '{{}}') > 0",
                quote(name)
            )
        })
        .collect();
    Ok(format!("({})", any.join(" OR ")))
}

/// Rows after the cursor's `(sort value, id)` in the order of `sort`.
fn after(sql: &mut Sql, sort: &Sort, key: (Value, Value)) -> Result<String, Bad> {
    let (value, id) = key;
    let id = check_class("cursor", Class::Uuid, &id)?;
    let op = if sort.descending { "<" } else { ">" };
    let id = format!("t.id {op} {}", sql.cast(Class::Uuid, id));
    if sort.column == "id" {
        return Ok(id);
    }
    let column = format!("t.{}", quote(&sort.column));
    if value.is_null() {
        return Ok(format!("({column} IS NULL AND {id})"));
    }
    let value = check_class("cursor", sort.class, &value)?;
    let cast = sql.cast(sort.class, value);
    Ok(format!(
        "({column} {op} {cast} OR ({column} = {cast} AND {id}) OR {column} IS NULL)"
    ))
}

/// The page query of `body` over the table of `slug`, and the sort it pages by.
pub(crate) fn select(slug: &str, spec: &ApiSpec, body: &QueryBody) -> Result<(Sql, Sort)> {
    let mut sql = Sql::default();
    let mut clauses = Vec::new();
    for (i, cond) in body.conditions.iter().enumerate() {
        clauses.push(condition(spec, &mut sql, &format!("where[{i}]"), cond)?);
    }
    if let Some(q) = body.q.as_deref().filter(|q| !q.trim().is_empty()) {
        clauses.push(search(spec, &mut sql, q.trim())?);
    }
    let sort = sort(spec, body.sort.as_deref())?;
    let page = page_of(body);
    if let Some(key) = page.cursor_key::<(Value, Value)>()? {
        clauses.push(
            after(&mut sql, &sort, key).map_err(|bad| Error::BadRequest {
                code: "invalid_cursor",
                message: format!("invalid cursor: {}", bad.reason),
            })?,
        );
    }
    let filter = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    let dir = if sort.descending { "DESC" } else { "ASC" };
    let order = if sort.column == "id" {
        format!("t.id {dir}")
    } else {
        format!("t.{} {dir} NULLS LAST, t.id {dir}", quote(&sort.column))
    };
    sql.text = format!(
        "SELECT to_jsonb(t.*) FROM {} t{filter} ORDER BY {order} LIMIT {}",
        table(slug),
        page.fetch()
    );
    Ok((sql, sort))
}

pub(crate) fn page_of(body: &QueryBody) -> ListQuery {
    ListQuery {
        limit: body.limit,
        cursor: body.cursor.clone(),
    }
}

/// The page of `rows` fetched by [`select`], with the cursor to the next one.
pub(crate) fn page(rows: Vec<Value>, body: &QueryBody, sort: &Sort) -> Result<Page<Value>> {
    let field = |row: &Value, name: &str| row.get(name).cloned().unwrap_or(Value::Null);
    Page::from_rows(rows, &page_of(body), |row| {
        (field(row, &sort.column), field(row, "id"))
    })
}

/// A list's query string as a query: `?<field>=<value>` filters by equality.
pub(crate) fn from_params(spec: &ApiSpec, params: &BTreeMap<String, String>) -> Result<QueryBody> {
    let mut body = QueryBody {
        q: params.get("q").cloned(),
        sort: params.get("sort").cloned(),
        cursor: params.get("cursor").cloned(),
        ..QueryBody::default()
    };
    if let Some(limit) = params.get("limit") {
        body.limit = Some(
            limit
                .parse()
                .map_err(|error| Bad::at("limit", format!("must be a whole number ({error})")))?,
        );
    }
    for (name, text) in params
        .iter()
        .filter(|(k, _)| !RESERVED.contains(&k.as_str()))
    {
        let class =
            column_class(spec, name).ok_or_else(|| Bad::at(name, "is not a field of this API"))?;
        body.conditions.push(Condition {
            field: name.clone(),
            op: Op::Eq,
            value: parse_text(name, class, text)?,
        });
    }
    Ok(body)
}

/// `AND`ed equality conditions for a batch op's `expect` (null: is null).
pub(crate) fn expect(
    spec: &ApiSpec,
    sql: &mut Sql,
    expect: &Map<String, Value>,
) -> Result<String, Bad> {
    let mut clauses = vec!["TRUE".to_owned()];
    for (field, value) in expect {
        let cond = Condition {
            field: field.clone(),
            op: if value.is_null() { Op::IsNull } else { Op::Eq },
            value: value.clone(),
        };
        clauses.push(condition(spec, sql, &format!("expect.{field}"), &cond)?);
    }
    Ok(clauses.join(" AND "))
}
