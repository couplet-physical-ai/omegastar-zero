//! The export query string.

use serde::Deserialize;
use utoipa::IntoParams;

use super::Format;

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ExportQuery {
    /// markdown (default), html, print (standalone print-ready HTML) or zip (the subtree as markdown files)
    pub format: Option<Format>,
    /// true: the page and its visible descendants as a `.zip` of files in `format` (at most 500 pages)
    pub children: Option<bool>,
}
