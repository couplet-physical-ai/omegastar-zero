use std::error::Error;

/// Commands the app may call. `take_opened` runs in Rust; the others run in the Swift plugin on iOS.
const COMMANDS: &[&str] = &[
    "take_opened",
    "push_state",
    "push_register",
    "push_reset",
    "push_set_badge",
    "push_take_pending",
    "push_complete",
    "biometric_state",
    "secret_store",
    "secret_has",
    "secret_read",
    "secret_delete",
    "haptic",
    "register_listener",
    "remove_listener",
];

fn main() -> Result<(), Box<dyn Error>> {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .try_build()?;
    Ok(())
}
