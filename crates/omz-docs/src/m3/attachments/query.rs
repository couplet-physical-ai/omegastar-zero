//! Query strings of the download routes.

use serde::Deserialize;
use utoipa::IntoParams;

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ContentQuery {
    /// true: always `Content-Disposition: attachment`
    #[serde(default)]
    pub download: bool,
}
