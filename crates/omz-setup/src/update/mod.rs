//! Server updates from the app.
//! Every few hours the server asks for the latest release, and tells the admins about a new one.
//! Update now, or the maintenance window when the admins turned that on, downloads it and checks `SHA256SUMS`.
//! It unpacks the release next to the running one and hands over to the update unit.
//! That unit switches, restarts, and rolls back when the new server does not come up.
//! The release logic lives in `omz-update`.

mod api;
mod apply;
mod schedule;
mod store;

pub(crate) use api::{UpdateApi, router};
pub(crate) use schedule::run as schedule;
