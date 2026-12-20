//! Server updates from the app.
//! Every few hours the server asks for the latest release, and tells the admins about a new one.
//! Update now, or the maintenance window when the admins turned that on, downloads it and checks `SHA256SUMS`.
//! It unpacks the release next to the running one and hands over to the update unit.
//! That unit switches, restarts, and rolls back when the new server does not come up.
//! The release logic lives in `lib/update`.
//!
//! The OpenAPI document of these operations (utoipa `UpdateApi`) is part
//! of the setup module's `openapi.ts`.

export { adoptListenStore } from "./apply.ts";
export { router } from "./api.ts";
export { run as schedule } from "./schedule.ts";
