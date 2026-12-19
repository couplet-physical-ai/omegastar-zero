//! The merged API description: every enabled module's operations, the config APIs and the service modules.

import { type AppState, logger, mergeOpenApi, newOpenApi, type OpenApi, VERSION } from "../../core/index.ts";
import { dynamicOpenapi } from "../platform/index.ts";
import { openapi as servicesOpenapi } from "../services/index.ts";

const PLATFORM = "platform";

const log = logger("omz_mcp");

/// The API description served at `/api/openapi.json`: the operations of every enabled module,
/// plus the generated config APIs while the platform module is enabled and the database is up,
/// plus the operations of every enabled service module.
export async function openapi(state: AppState): Promise<OpenApi> {
  const merged = newOpenApi("Omegastar Zero", VERSION);
  for (const module of state.modules()) {
    if (module.isEnabled()) {
      mergeOpenApi(merged, module.spec.openapi());
    }
  }
  if (state.module(PLATFORM)?.isEnabled() === true) {
    try {
      mergeOpenApi(merged, await dynamicOpenapi(state));
    } catch (error) {
      log.debug("config APIs left out of the API description", { error });
    }
  }
  mergeOpenApi(merged, await servicesOpenapi(state));
  return merged;
}
