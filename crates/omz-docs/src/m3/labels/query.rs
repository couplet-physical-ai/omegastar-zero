//! Query strings of the label and backlink lists.

use omz_core::page::ListQuery;
use serde::Deserialize;
use utoipa::IntoParams;

/// A page of a list: `limit` and the previous page's `next_cursor`.
#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct Paged {
    /// 1 to 200, default 50
    pub limit: Option<u32>,
    /// `next_cursor` of the previous page
    pub cursor: Option<String>,
}

impl From<Paged> for ListQuery {
    fn from(paged: Paged) -> Self {
        Self {
            limit: paged.limit,
            cursor: paged.cursor,
        }
    }
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct LabelFilter {
    /// Name prefix
    pub q: Option<String>,
}
