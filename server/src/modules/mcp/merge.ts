//! The merged API description: every enabled module's operations, the config APIs and the service modules.

import {
  type AppState,
  copyOpenApi,
  logger,
  type Module,
  mergeOpenApi,
  newOpenApi,
  type OpenApi,
  serializeOpenApi,
  VERSION,
} from "../../core/index.ts";
import { dynamicOpenapi } from "../platform/index.ts";
import { openapi as servicesOpenapi } from "../services/index.ts";

const PLATFORM = "platform";

const log = logger("omz_mcp");

/// The merged description and its text, as `/api/openapi.json` serves it. Callers must not change `doc`.
export interface Described {
  readonly doc: OpenApi;
  readonly text: string;
}

/// The last description built for one server, and what it was built from.
interface Built extends Described {
  readonly key: string;
}

/// The key of each server's last description in [`AppState.extension`].
const LAST = Symbol("omz_mcp.described");

/// The API description served at `/api/openapi.json` includes operations from every enabled module.
/// It includes generated config APIs while the platform module is enabled and the database is up.
/// It also includes operations from every enabled service module.
/// Each call answers a copy the caller may change.
export async function openapi(state: AppState): Promise<OpenApi> {
  return copyOpenApi((await describe(state)).doc);
}

/// The description as it is now, built again only when one of its parts changed.
/// A module's own fragment is fixed, so the enabled modules decide that part.
/// The config APIs and the service modules are read on every call, as v0.2.5 read them.
export async function describe(state: AppState): Promise<Described> {
  const enabled = state.modules().filter((module) => module.isEnabled());
  const dynamic = await configApis(state);
  const services = await servicesOpenapi(state);
  const ids = enabled.map((module) => module.spec.id).join(",");
  const key = `${ids}\u0000${dynamic === undefined ? "" : serializeOpenApi(dynamic)}\u0000${serializeOpenApi(services)}`;
  const last = state.extension(LAST, () => ({ built: undefined as Built | undefined }));
  if (last.built !== undefined && last.built.key === key) {
    return last.built;
  }
  const doc = merged(enabled, dynamic, services);
  const built: Built = { key, doc, text: serializeOpenApi(doc) };
  last.built = built;
  return built;
}

/// The config APIs while the platform module is enabled; `undefined` when it is off or they cannot be read.
async function configApis(state: AppState): Promise<OpenApi | undefined> {
  if (state.module(PLATFORM)?.isEnabled() !== true) {
    return undefined;
  }
  try {
    return await dynamicOpenapi(state);
  } catch (error) {
    log.debug("config APIs left out of the API description", { error });
    return undefined;
  }
}

/// The modules' fragments in order, then the config APIs, then the service modules.
function merged(enabled: readonly Module[], dynamic: OpenApi | undefined, services: OpenApi): OpenApi {
  const doc = newOpenApi("Omegastar Zero", VERSION);
  for (const module of enabled) {
    mergeOpenApi(doc, module.spec.openapi());
  }
  if (dynamic !== undefined) {
    mergeOpenApi(doc, dynamic);
  }
  mergeOpenApi(doc, services);
  return doc;
}
