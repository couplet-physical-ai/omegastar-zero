// The module id and permissions `ID`, `READ`, `WRITE` and `ADMIN` come from the crate root.
// Keeping them here lets route files import permissions without importing `index.ts`, which imports those routes.

export const ID = "sign";
export const READ = "sign:read";
export const WRITE = "sign:write";
export const ADMIN = "sign:admin";
