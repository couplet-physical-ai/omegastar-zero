//! Passwords: accounts on the bundled Vaultwarden server, helper endpoints and the `/vault` reverse proxy.
//! Vault items are encrypted and decrypted in the app; this module never sees a secret or a master password.

import { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv } from "../../core/index.ts";
import { routes as apiRoutes } from "./api.ts";
import { openapi } from "./openapi.ts";
import { routes as proxyRoutes } from "./proxy.ts";

export { bootstrap, deactivate, delete, provision } from "./admin.ts";

/// The Passwords module. Its migrations would take versions 6000 to 6999; it has none.
export function spec(): ModuleSpec {
  return {
    id: "passwords",
    name: "Passwords",
    defaultEnabled: true,
    migrations: null,
    routes,
    openapi,
  };
}

/// `api::routes().merge(proxy::routes()).with_state(state)`.
function routes(state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>().route("/", apiRoutes(state)).route("/", proxyRoutes(state));
}
