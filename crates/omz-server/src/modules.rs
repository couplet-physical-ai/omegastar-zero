use omz_core::ModuleSpec;

/// Every built-in module, in the order the app lists them. Add a module with one line here.
pub fn all() -> Vec<ModuleSpec> {
    vec![
        omz_setup::spec(),
        omz_identity::spec(),
        omz_platform::spec(),
        omz_people::spec(),
        omz_connections::spec(),
        omz_vault::spec(),
        omz_chat::spec(),
        omz_docs::spec(),
        omz_erp::spec(),
        omz_sign::spec(),
        omz_meet::spec(),
        omz_tasks::spec(),
        omz_notify::spec(),
        omz_mentions::spec(),
        omz_mcp::spec(),
        omz_services::spec(),
        omz_proxmox::spec(),
        omz_ui::spec(),
    ]
}
