//! Query strings of the version routes.

use omz_core::page::ListQuery;
use omz_core::{Error, Result};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::Against;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReadFormat {
    #[default]
    Json,
    Markdown,
    Html,
    Text,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct VersionsQuery {
    /// 1 to 200, default 50
    pub limit: Option<u32>,
    /// `next_cursor` of the previous page
    pub cursor: Option<String>,
}

impl From<VersionsQuery> for ListQuery {
    fn from(query: VersionsQuery) -> Self {
        Self {
            limit: query.limit,
            cursor: query.cursor,
        }
    }
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct VersionQuery {
    /// json (default), markdown, html or text
    #[param(inline)]
    pub format: Option<ReadFormat>,
    /// format=markdown: `<!-- b:ID -->` before every block (default true)
    pub block_ids: Option<bool>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DiffQuery {
    /// A version number, or `head` (default: the current content)
    pub against: Option<String>,
}

/// `against`: blank or `head` is the current content, else a version number.
pub(super) fn against(raw: Option<&str>) -> Result<Against> {
    match raw.map(str::trim) {
        None | Some("" | "head") => Ok(Against::Head),
        Some(number) => number
            .parse()
            .map(Against::Version)
            .map_err(|error| Error::BadRequest {
                code: "docs_bad_query",
                message: format!("against must be a version number or head ({error})"),
            }),
    }
}

#[cfg(test)]
mod tests {
    use super::{Against, against};

    #[test]
    fn against_is_head_or_a_number() {
        assert_eq!(against(None).unwrap(), Against::Head);
        assert_eq!(against(Some(" head ")).unwrap(), Against::Head);
        assert_eq!(against(Some("")).unwrap(), Against::Head);
        assert_eq!(against(Some("3")).unwrap(), Against::Version(3));
        assert_eq!(
            against(Some("x")).unwrap_err().body().error.code,
            "docs_bad_query"
        );
    }
}
