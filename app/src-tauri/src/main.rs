#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Opening a window needs a display, so no test can run this.
#[cfg_attr(test, mutants::skip)]
fn main() -> Result<(), tauri::Error> {
    tauri::Builder::default().run(tauri::generate_context!())
}
