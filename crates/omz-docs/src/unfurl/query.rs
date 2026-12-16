use serde::Deserialize;
use utoipa::IntoParams;

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct UnfurlQuery {
    /// The link (at most 8192 characters)
    pub url: Option<String>,
}
