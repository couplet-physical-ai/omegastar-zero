//! Config APIs: specs with typed fields that become tables `omz.x_<slug>` and routes `/api/v1/x/<slug>`.

pub(crate) mod batch;
pub(crate) mod describe;
pub(crate) mod http;
pub(crate) mod manage;
pub(crate) mod migrate;
pub(crate) mod openapi;
pub(crate) mod query;
pub(crate) mod records;
pub(crate) mod spec;
pub(crate) mod values;
