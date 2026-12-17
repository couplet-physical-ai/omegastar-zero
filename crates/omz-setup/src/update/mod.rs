//! Server updates from the app: every few hours the server asks for the latest release and tells the admins about a
//! new one; Update now (or the maintenance window, when the admins turned that on) downloads it, checks it against
//! `SHA256SUMS`, unpacks it next to the running release and hands over to the update unit, which switches, restarts
//! and rolls back when the new server does not come up. The release logic lives in `omz-update`.

mod api;
mod apply;
mod schedule;
mod store;

pub(crate) use api::{UpdateApi, router};
pub(crate) use schedule::run as schedule;
