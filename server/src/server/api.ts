//! Health, the module registry and the API description.

import type { Context } from "hono";
import { z } from "zod";

import {
  ADMIN,
  type AppState,
  actorOf,
  jsonBody,
  type Module,
  module,
  ModuleState,
  type OmzEnv,
  OmzError,
  Page,
  pathParam,
  VERSION,
} from "../core/index.ts";
import { describe } from "../modules/mcp/index.ts";
import { recordChange, storedVersion } from "../modules/services/changes.ts";
import {
  isService,
  type Listed,
  modules as serviceModules,
  setState as setServiceState,
} from "../modules/services/index.ts";

const PROBE_TIMEOUT_MS = 2000;

/// `starting`: set up, but a bundled service does not answer yet (after a reboot, say).
type HealthMode = "setup" | "starting" | "ready";

type ServiceStatus = "up" | "starting";

interface Services {
  keycloak: ServiceStatus;
  vaultwarden: ServiceStatus;
  zulip: ServiceStatus;
}

interface Health {
  ok: boolean;
  version: string;
  mode: HealthMode;
  services?: Services;
}

function allUp(found: Services): boolean {
  return [found.keycloak, found.vaultwarden, found.zulip].every((status) => status === "up");
}

/// Whether the service answers 2xx at `url`; a service without a URL counts as up.
async function probe(state: AppState, url: string | undefined, host?: string): Promise<ServiceStatus> {
  if (url === undefined) return "up";
  try {
    const headers: Record<string, string> = host === undefined ? {} : { host };
    const response = await state.http().fetch(url, { headers, timeoutMs: PROBE_TIMEOUT_MS });
    await response.body?.cancel().catch(() => {});
    return response.ok ? "up" : "starting";
  } catch {
    return "starting";
  }
}

function under(base: string | undefined, path: string): string | undefined {
  return base === undefined ? undefined : `${base.replace(/\/+$/, "")}${path}`;
}

/// How long a finished round of probes answers later calls too.
/// Calls that come together share one round, so a busy server does not probe each service once per call.
const PROBE_REUSE_MS = 1000;

/// The last round of probes of each server: when it started, and its answer.
const rounds = new WeakMap<AppState, { at: number; found: Promise<Services> }>();

/// The services' state from a round started at most [`PROBE_REUSE_MS`] ago, else from a new round.
function services(state: AppState): Promise<Services> {
  const now = Date.now();
  const last = rounds.get(state);
  if (last !== undefined && now - last.at < PROBE_REUSE_MS) return last.found;
  const found = probeAll(state);
  rounds.set(state, { at: now, found });
  return found;
}

/// Starts a round of service probes now, in ready mode, so the first `/healthz` calls after a start share it.
/// The server calls it as it starts, before the port takes requests: the outbound connections open while it binds.
export function probeEarly(state: AppState): void {
  if (state.mode() !== "setup") void services(state);
}

/// Keycloak on its health URL, the others under their configured URLs. Zulip answers 400 to a host it does not
/// know, such as a K3s Service's cluster IP, so its probe says `localhost`.
async function probeAll(state: AppState): Promise<Services> {
  const config = state.config();
  const keycloak = config.keycloak.url === undefined ? undefined : config.keycloakHealthUrl();
  const [keycloakStatus, vaultwarden, zulip] = await Promise.all([
    probe(state, keycloak),
    probe(state, under(config.vault.url, "/alive")),
    probe(state, under(config.zulip.url, "/health"), "localhost"),
  ]);
  return { keycloak: keycloakStatus, vaultwarden, zulip };
}

/// `GET /healthz`: the version and mode; in ready mode also whether each bundled service answers.
export function healthz(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    let health: Health;
    if (state.mode() === "setup") {
      health = { ok: true, version: VERSION, mode: "setup" };
    } else {
      const found = await services(state);
      health = { ok: true, version: VERSION, mode: allUp(found) ? "ready" : "starting", services: found };
    }
    return c.json(health);
  };
}

/// Whether a module is compiled into the server or a service module installed on it.
type Kind = "built_in" | "service";

interface ModuleView {
  id: string;
  name: string;
  enabled: boolean;
  kind: Kind;
}

function builtIn(found: Module): ModuleView {
  return { id: found.spec.id, name: found.spec.name, enabled: found.isEnabled(), kind: "built_in" };
}

function service(listed: Listed): ModuleView {
  return { id: listed.id, name: listed.name, enabled: listed.enabled, kind: "service" };
}

/// `GET /api/modules`: built-in modules in their order, then the installed service modules.
export function listModules(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    const items: ModuleView[] = state.modules().map(builtIn);
    for (const listed of await serviceModules(state)) items.push(service(listed));
    return c.json(Page.of(items));
  };
}

const SetModule = z.object({ enabled: z.boolean() });

/// `PATCH /api/modules/{id}` with `{"enabled": bool}`: admins switch a built-in or service module on or off.
export function setModule(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathParam(c, "id");
    const body = await jsonBody(c, SetModule);
    actor.require(ADMIN);
    const wanted = ModuleState.from(body.enabled);
    const change = body.enabled ? "enable" : "disable";
    if (state.module(id) === undefined && (await isService(state, id))) {
      const target = { kind: "service" as const, id, before: await storedVersion(state, id) };
      const work = (): Promise<Listed> => setServiceState(state, id, wanted);
      const listed = await recordChange(state, actor, change, target, work, () => null);
      return c.json(service(listed));
    }
    // A module compiled into the server has the server's version.
    const target = { kind: "built_in" as const, id, before: state.module(id) === undefined ? null : VERSION };
    await recordChange(state, actor, change, target, () => module.setState(state, id, wanted), () => null);
    const found = state.module(id);
    if (found === undefined) throw OmzError.notFound("module");
    return c.json(builtIn(found));
  };
}

/// `GET /api/openapi.json`: the operations of every enabled module, merged.
export function openapi(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> =>
    c.body((await describe(state)).text, 200, { "content-type": "application/json" });
}

/// The answer for a path no route serves: 404 `not_found`, `route not found`.
export function noRoute(): Response {
  return OmzError.notFound("route").toResponse();
}
