//! Query-string parsing (`space` and `label` repeat, which axum's `Query` cannot read) and the checked plan.

use axum::extract::Query;
use axum::http::Uri;
use chrono::{DateTime, Utc};
use omz_core::Result;
use omz_core::page::ListQuery;
use serde::Deserialize;
use url::form_urlencoded;
use utoipa::IntoParams;
use uuid::Uuid;

use super::{In, MAX_QUERY_CHARS, bad, highlight};

/// `GET /api/v1/docs/search` parameters; `space` and `label` repeat.
#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SearchQuery {
    /// Websearch syntax: `"exact phrase"`, `-not`, `or` (1 to 500 characters)
    #[serde(default)]
    pub q: String,
    /// Space key; repeat for several spaces
    #[serde(default)]
    pub space: Vec<String>,
    /// Label; repeat to match pages with any of them
    #[serde(default)]
    pub label: Vec<String>,
    /// Who created the page: a person id, or an email (any case); unknown and inactive people match nothing
    pub author: Option<String>,
    /// Only pages whose content changed after this time
    pub updated_after: Option<DateTime<Utc>>,
    /// all (default), title or body
    #[serde(rename = "in", default)]
    #[param(inline)]
    pub scope: In,
    /// Also rank matches by similar meaning (default true; needs pgvector and an embeddings endpoint)
    pub semantic: Option<bool>,
    /// 1 to 200, default 50
    pub limit: Option<u32>,
    /// `next_cursor` of the previous page
    pub cursor: Option<String>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct QuickQuery {
    /// Part of the title (typos tolerated with `pg_trgm`); blank lists the latest edited pages
    pub q: Option<String>,
    /// Only pages of this space (key)
    pub space: Option<String>,
    /// 1 to 20, default 10
    pub limit: Option<i64>,
}

const REPEATED: [&str; 2] = ["space", "label"];

#[derive(Deserialize)]
struct Scalars {
    #[serde(default)]
    q: String,
    author: Option<String>,
    updated_after: Option<DateTime<Utc>>,
    #[serde(rename = "in", default)]
    scope: In,
    semantic: Option<bool>,
    limit: Option<u32>,
    cursor: Option<String>,
}

/// Reads the raw query string; a scalar of the wrong type is a 400.
pub(super) fn parse(raw: Option<&str>) -> Result<SearchQuery> {
    let pairs: Vec<(String, String)> = form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let list = |name: &str| {
        pairs
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
            .collect::<Vec<_>>()
    };
    let scalars = pairs
        .iter()
        .filter(|(key, _)| !REPEATED.contains(&key.as_str()));
    let rest = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(scalars)
        .finish();
    let uri: Uri = format!("/?{rest}")
        .parse()
        .map_err(|error| bad(&format!("unreadable query string: {error}")))?;
    let Query(scalars) =
        Query::<Scalars>::try_from_uri(&uri).map_err(|error| bad(&error.body_text()))?;
    Ok(SearchQuery {
        q: scalars.q,
        space: list("space"),
        label: list("label"),
        author: scalars.author,
        updated_after: scalars.updated_after,
        scope: scalars.scope,
        semantic: scalars.semantic,
        limit: scalars.limit,
        cursor: scalars.cursor,
    })
}

/// A checked search: trimmed text, the highlight text, the typo text and the filters.
#[derive(Debug)]
pub(super) struct Plan {
    pub(super) q: String,
    /// `q` without negated terms (`ts_headline` would mark those too)
    pub(super) hq: String,
    pub(super) scope: In,
    /// Text for the title typo match, when the query has no operators
    pub(super) fuzzy: Option<String>,
    pub(super) spaces: Vec<String>,
    pub(super) labels: Vec<String>,
    pub(super) author: Option<Author>,
    pub(super) after: Option<DateTime<Utc>>,
    /// Re-rank by meaning: asked for (the default) and the words may match anywhere
    pub(super) semantic: bool,
    pub(super) list: ListQuery,
    /// Rows strictly below this `(score, id)`
    pub(super) before: (f64, Uuid),
}

impl Plan {
    pub(super) fn author_id(&self) -> Option<Uuid> {
        match &self.author {
            Some(Author::Id(id)) => Some(*id),
            Some(Author::Email(_)) | None => None,
        }
    }

    pub(super) fn author_email(&self) -> Option<&str> {
        match &self.author {
            Some(Author::Email(email)) => Some(email.as_str()),
            Some(Author::Id(_)) | None => None,
        }
    }
}

/// The `author` filter: a person id or an email; both resolve inside the search statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Author {
    Id(Uuid),
    Email(String),
}

impl Author {
    /// Blank is no filter; a uuid is an id; text with `@` is an email; anything else is a 400.
    fn parse(raw: &str) -> Result<Option<Self>> {
        let author = raw.trim();
        if author.is_empty() {
            return Ok(None);
        }
        if let Ok(id) = Uuid::parse_str(author) {
            return Ok(Some(Self::Id(id)));
        }
        if author.contains('@') {
            return Ok(Some(Self::Email(author.to_lowercase())));
        }
        Err(bad("author takes a person id or an email"))
    }
}

pub(super) fn plan(query: &SearchQuery) -> Result<Plan> {
    let q = query_text(&query.q)?;
    let list = ListQuery {
        limit: query.limit,
        cursor: query.cursor.clone(),
    };
    let before = list
        .cursor_key::<(f64, Uuid)>()?
        .unwrap_or((f64::MAX, Uuid::max()));
    Ok(Plan {
        hq: highlight::positive(&q),
        fuzzy: highlight::fuzzy(&q, query.scope),
        scope: query.scope,
        spaces: cleaned(&query.space, str::to_owned),
        labels: cleaned(&query.label, str::to_lowercase),
        author: query
            .author
            .as_deref()
            .map(Author::parse)
            .transpose()?
            .flatten(),
        after: query.updated_after,
        semantic: query.semantic.unwrap_or(true) && query.scope == In::All,
        list,
        before,
        q,
    })
}

fn query_text(raw: &str) -> Result<String> {
    let q = raw.trim();
    let n = q.chars().count();
    if n == 0 || n > MAX_QUERY_CHARS {
        return Err(bad(
            "q must be 1-500 characters (websearch syntax: \"exact phrase\", -not, or)",
        ));
    }
    Ok(q.to_owned())
}

fn cleaned(values: &[String], f: impl Fn(&str) -> String) -> Vec<String> {
    values
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(f)
        .collect()
}

#[cfg(test)]
mod tests {
    use omz_core::page::encode_cursor;
    use uuid::Uuid;

    use super::{Author, In, SearchQuery, parse, plan};

    #[test]
    fn repeated_spaces_and_labels_are_lists_and_scalars_are_typed() {
        let query = parse(Some(
            "q=road+map&space=ENG&space=OPS&label=Plan&in=title&limit=5",
        ))
        .unwrap();
        assert_eq!(query.q, "road map");
        assert_eq!(query.space, ["ENG", "OPS"]);
        assert_eq!(query.label, ["Plan"]);
        assert_eq!(query.scope, In::Title);
        assert_eq!(query.limit, Some(5));
        assert_eq!(parse(None).unwrap().q, "");
        assert_eq!(
            parse(Some("q=a&limit=many")).unwrap_err().body().error.code,
            "docs_bad_query"
        );
        assert_eq!(
            parse(Some("q=a&in=nowhere")).unwrap_err().body().error.code,
            "docs_bad_query"
        );
    }

    fn query(q: &str) -> SearchQuery {
        SearchQuery {
            q: q.to_owned(),
            ..SearchQuery::default()
        }
    }

    #[test]
    fn a_plan_trims_lowers_labels_and_reads_its_cursor() {
        let mut search = query("  plan -draft ");
        search.label = vec![" Road ".to_owned(), " ".to_owned()];
        search.space = vec!["ENG".to_owned(), String::new()];
        let id = Uuid::from_u128(7);
        search.cursor = Some(encode_cursor(&(0.5_f64, id)).unwrap());
        let checked = plan(&search).unwrap();
        assert_eq!(checked.q, "plan -draft");
        assert_eq!(checked.hq, "plan ");
        assert_eq!(checked.fuzzy, None);
        assert_eq!(checked.labels, ["road"]);
        assert_eq!(checked.spaces, ["ENG"]);
        assert_eq!(checked.before, (0.5, id));
        let first = plan(&query("plan")).unwrap();
        assert_eq!(first.before, (f64::MAX, Uuid::max()));
        assert_eq!(first.fuzzy.as_deref(), Some("plan"));
    }

    #[test]
    fn queries_are_one_to_five_hundred_characters() {
        assert!(plan(&query(" ")).is_err());
        assert!(plan(&query(&"a".repeat(500))).is_ok());
        assert!(plan(&query(&"é".repeat(500))).is_ok());
        assert!(plan(&query(&"a".repeat(501))).is_err());
    }

    #[test]
    fn authors_are_ids_or_emails() {
        let id = Uuid::from_u128(9);
        let mut search = query("x");
        search.author = Some(format!(" {id} "));
        let by_id = plan(&search).unwrap();
        assert_eq!(by_id.author, Some(Author::Id(id)));
        assert_eq!((by_id.author_id(), by_id.author_email()), (Some(id), None));
        search.author = Some("Ana@Example.org".to_owned());
        let by_email = plan(&search).unwrap();
        assert_eq!(
            (by_email.author_id(), by_email.author_email()),
            (None, Some("ana@example.org"))
        );
        search.author = Some("  ".to_owned());
        assert_eq!(plan(&search).unwrap().author, None);
        search.author = Some("ana".to_owned());
        assert!(plan(&search).is_err());
    }
}
