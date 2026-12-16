use tauri_build::{AppManifest, Attributes, try_build};

const COMMANDS: &[&str] = &[
    "omz_profile_load",
    "omz_profile_save",
    "omz_probe",
    "omz_request",
    "omz_stream",
    "omz_stream_cancel",
    "docs_ws_open",
    "docs_ws_send",
    "docs_ws_close",
];

fn main() -> anyhow::Result<()> {
    try_build(Attributes::new().app_manifest(AppManifest::new().commands(COMMANDS)))
}
