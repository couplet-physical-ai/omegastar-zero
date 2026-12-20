//! The `server.runtime.*` operations: where the bundled services run on K3s,
//! their health, images and logs, and rolling them out again.
//! Admins, agents over MCP and `omzero server runtime …` all use them.
//!
//! The OpenAPI document of these operations lives in the module's
//! `openapi.ts` (utoipa `RuntimeApi`: server.runtime.show, logs, reconcile, restart).

import { Hono } from "hono";
import { z } from "zod";

import {
  actorOf,
  type Config,
  dbg,
  jsonResponse,
  logger,
  type OmzEnv,
  OmzError,
  pathParam,
  queryParams,
  serde,
  string,
  u32,
} from "../../core/index.ts";
import { type Health, Runtime, RuntimeError, type ServiceSpec, type Target } from "../../lib/runtime/index.ts";
import { SetupError } from "./error.ts";
import type { Setup } from "./machine.ts";
import { Bundled } from "./services.ts";
import * as upgrade from "./upgrade.ts";

const READ = "platform:read";
const ADMIN = "platform:admin";
const DEFAULT_LOG_LINES = 200;
const MAX_LOG_LINES = 2000;
/// How often a waiting rollout checks whether its turn has come.
const TURN_POLL_MS = 1000;

const log = logger("omz_setup::runtime_api");

/// Where the bundled services run and how they are.
export interface RuntimeView {
  /// Always `k3s`.
  kind: string;
  /// The namespace the services run in.
  namespace: string;
  /// The cluster's credentials file.
  k3s_config: string;
  services: ServiceView[];
  rollout: Rollout;
}

/// One bundled service.
export interface ServiceView {
  /// `keycloak`, `vaultwarden` or `zulip`.
  id: string;
  /// The K3s Deployment.
  name: string;
  health: HealthView;
  /// Why the health could not be read, when `health` is `unknown`.
  error: string | null;
  /// Where the server reaches it.
  url: string;
  /// What its health check asks.
  health_url: string;
  containers: ContainerView[];
}

/// A container of a service and its pinned image.
export interface ContainerView {
  name: string;
  image: string;
}

/// What the runtime says about a service.
/// `missing`: nothing runs under its name. `stopped`: it exists but does not run.
/// `starting`: K3s: it runs but is not ready yet. `ready`. `unknown`: the runtime could not be asked; see `error`.
export type HealthView = "missing" | "stopped" | "starting" | "ready" | "unknown";

/// `From<Health> for HealthView`.
export function healthView(health: Health): HealthView {
  switch (health) {
    case "Missing":
      return "missing";
    case "Stopped":
      return "stopped";
    case "Starting":
      return "starting";
    case "Ready":
      return "ready";
  }
}

/// A rollout: `server.runtime.reconcile`, `server.runtime.restart`, or the server start applying new settings
/// and images.
export interface Rollout {
  status: RolloutStatus;
  /// `start`, `reconcile` or `restart <service>`.
  action: string | null;
  /// What it did or why it failed.
  detail: string;
  /// Rollouts asked for while this one runs, in the order they will run.
  queued: string[];
}

/// When a rollout asked for runs: `Now` it started; `Queued` it waits for the rollouts before it;
/// `Joined` the same rollout already waits and this ask joins it.
export type Turn = "Now" | "Queued" | "Joined";

export type RolloutStatus = "idle" | "running" | "done" | "failed";

/// The last lines a container wrote.
export interface Logs {
  service: string;
  container: string;
  text: string;
}

/// The query of `server.runtime.logs`.
export interface LogQuery {
  lines: number | undefined;
  container: string | undefined;
}

/// How a rollout ended: `undefined` for `Ok(())`, else the error (`Result<(), SetupError>`).
export type Outcome = SetupError | undefined;

function initial(): Rollout {
  return { status: "idle", action: null, detail: "", queued: [] };
}

/// The rollout running or last run in this process.
let ROLLOUT: Rollout = initial();

/// Forgets every rollout, as a fresh process starts (each Rust test ran in a process of its own).
export function resetRollout(): void {
  ROLLOUT = initial();
}

/// A copy of the rollout state.
export function rollout(): Rollout {
  return { status: ROLLOUT.status, action: ROLLOUT.action, detail: ROLLOUT.detail, queued: [...ROLLOUT.queued] };
}

/// Marks a rollout running; false when one already runs.
export function begin(action: string): boolean {
  if (ROLLOUT.status === "running") return false;
  start(ROLLOUT, action);
  return true;
}

function start(state: Rollout, action: string): void {
  state.status = "running";
  state.action = action;
  state.detail = "";
}

/// Starts `action` when nothing runs or waits, else puts it at the end of the queue,
/// unless the same rollout already waits.
export function claim(action: string): Turn {
  if (ROLLOUT.status !== "running" && ROLLOUT.queued.length === 0) {
    start(ROLLOUT, action);
    return "Now";
  }
  if (ROLLOUT.queued.some((waiting) => waiting === action)) return "Joined";
  ROLLOUT.queued.push(action);
  return "Queued";
}

/// Starts the queued `action` when it is first in the queue and nothing runs; false while it must wait.
export function takeTurn(action: string): boolean {
  if (ROLLOUT.status === "running" || ROLLOUT.queued[0] !== action) return false;
  ROLLOUT.queued.splice(0, 1);
  start(ROLLOUT, action);
  return true;
}

/// Says why the running rollout is still running, as before it tries again.
export function note(detail: string): void {
  ROLLOUT.detail = detail;
}

/// Shows what the running rollout is waiting for; nothing changes when no rollout runs.
export function live(detail: string): void {
  if (ROLLOUT.status === "running") ROLLOUT.detail = detail;
}

/// Returns once `action` runs: at once when nothing runs or waits, else after the rollouts queued before it.
export async function awaitTurn(action: string): Promise<void> {
  const taken = claim(action);
  announce(action, taken);
  if (taken !== "Now") await waitTurn(action);
}

/// Ends the running rollout's turn while it waits to try again, so the rollouts queued behind it run meanwhile.
/// It shows as failed, with `detail`, until it takes its next turn.
export function pause(detail: string): void {
  ROLLOUT.status = "failed";
  ROLLOUT.detail = detail;
}

/// Records how the running rollout ended.
export function finish(outcome: Outcome): void {
  if (outcome === undefined) {
    ROLLOUT.status = "done";
    ROLLOUT.detail = "every service is healthy";
  } else {
    ROLLOUT.status = "failed";
    ROLLOUT.detail = outcome.chain();
  }
}

/// One service as the API shows it; `health` is what the runtime answered or why it could not.
export function serviceView(
  config: Config,
  service: Bundled,
  shape: ServiceSpec,
  health: Health | RuntimeError,
): ServiceView {
  const [shown, error] =
    health instanceof RuntimeError ? (["unknown", health.chain()] as const) : ([healthView(health), null] as const);
  return {
    id: service.id(),
    name: shape.name,
    health: shown,
    error,
    url: service.url(config),
    health_url: service.healthUrl(config),
    containers: shape.containers.map((container) => ({ name: container.name, image: container.image })),
  };
}

/// The handler view uses the request's `signal`. A client disconnect kills the running `kubectl`.
/// The view then throws the abort, matching the dropped handler future. See [`dropped`].
async function view(config: Config, signal: AbortSignal): Promise<RuntimeView> {
  const runtime = Runtime.fromConfig(config);
  const services: ServiceView[] = [];
  for (const service of Bundled.ALL) {
    signal.throwIfAborted();
    const shape = service.shape();
    let health: Health | RuntimeError;
    try {
      health = await runtime.health(shape, { signal });
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      health = error;
    }
    signal.throwIfAborted();
    services.push(serviceView(config, service, shape, health));
  }
  return {
    kind: "k3s",
    namespace: config.runtime.namespaceOrDefault(),
    k3s_config: config.runtime.k3sConfigPath(),
    services,
    rollout: rollout(),
  };
}

/// If a client disconnects while the handler waits, nobody reads the response.
/// Axum drops the handler future; nginx records status 499 for a client-closed request. Nothing is logged.
function dropped(): Response {
  return new Response(null, { status: 499 });
}

/// `view` for a handler: [`dropped`] once the request is gone.
async function answer(config: Config, signal: AbortSignal, status: 200 | 202): Promise<Response> {
  let shown: RuntimeView;
  try {
    shown = await view(config, signal);
  } catch (error) {
    if (signal.aborted) return dropped();
    throw error;
  }
  return jsonResponse(shown, status);
}

/// The bundled service `id` names; 404 `bundled service not found` otherwise.
export function bundled(id: string): Bundled {
  const service = Bundled.fromId(id);
  if (service === undefined) throw OmzError.notFound("bundled service");
  return service;
}

/// The container `asked` for of `shape`, else the service's main one.
export function containerOf(service: Bundled, shape: ServiceSpec, asked: string | undefined): string {
  if (asked === undefined) return service.target().container;
  if (shape.containers.some((container) => container.name === asked)) return asked;
  const names = shape.containers.map((c) => c.name);
  throw OmzError.badRequest("unknown_container", `${service.id()} has the containers ${names.join(", ")}`);
}

/// Rollouts need a finished setup.
function mayRollOut(setup: Setup): void {
  if (setup.app().mode() !== "ready") {
    throw OmzError.conflict("setup_incomplete", "the services are still being set up");
  }
}

/// Runs `work` in the background as the rollout `action`.
/// While other rollouts run or wait, it waits for them and then runs.
/// Asking again for a rollout that already waits changes nothing.
function launch(setup: Setup, action: string, work: (setup: Setup) => Promise<void>): void {
  const turn = claim(action);
  if (turn === "Joined") return;
  announce(action, turn);
  const run = async (): Promise<void> => {
    if (turn === "Queued") await waitTurn(action);
    let outcome: Outcome;
    try {
      await work(setup);
      outcome = undefined;
    } catch (error) {
      outcome = asSetupError(error);
    }
    if (outcome !== undefined) log.warn("rollout failed", { action: dbg(action), error: outcome.chain() });
    finish(outcome);
  };
  void run().catch((error: unknown) => log.error("rollout task failed", { action: dbg(action), error: String(error) }));
}

/// Converts rollout failures to `SetupError`, matching Rust's `?` conversion.
function asSetupError(error: unknown): SetupError {
  return SetupError.from(error);
}

function announce(action: string, turn: Turn): void {
  const what = turn === "Now" ? "rollout started" : "rollout waits for the one running";
  log.info(what, { action: dbg(action) });
}

/// Returns once the queued `action` has started.
async function waitTurn(action: string): Promise<void> {
  while (!takeTurn(action)) await Bun.sleep(TURN_POLL_MS);
  log.info("rollout started", { action: dbg(action) });
}

/// `#[derive(Deserialize)] struct LogQuery` for axum's `Query<LogQuery>` (core's serde_urlencoded texts).
export const LogQuerySchema = serde(
  z.object({
    lines: u32().nullish().describe("How many lines, 200 by default and 2000 at most"),
    container: string()
      .nullish()
      .describe(
        "Which container; the main one by default. The chat pod has zulip, zulip-redis, zulip-memcached and zulip-rabbitmq",
      ),
  }),
  { name: "LogQuery" },
);

export function router(setup: Setup): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();

  // server.runtime.show
  app.get("/api/v1/server/runtime", async (c) => {
    actorOf(c).require(READ);
    return answer(setup.app().config(), c.req.raw.signal, 200);
  });

  // server.runtime.reconcile
  app.post("/api/v1/server/runtime/reconcile", async (c) => {
    actorOf(c).require(ADMIN);
    mayRollOut(setup);
    launch(setup, "reconcile", (running) => upgrade.reconcile(running));
    // The rollout runs on without the request; only the view it answers with is request-bound.
    return answer(setup.app().config(), c.req.raw.signal, 202);
  });

  // server.runtime.logs
  app.get("/api/v1/server/runtime/services/:service/logs", async (c) => {
    const actor = actorOf(c);
    const id = pathParam(c, "service");
    const signal = c.req.raw.signal;
    const parsed = queryParams(c, LogQuerySchema);
    const query: LogQuery = { lines: parsed.lines ?? undefined, container: parsed.container ?? undefined };
    actor.require(ADMIN);
    const service = bundled(id);
    const shape = service.shape();
    const container = containerOf(service, shape, query.container);
    const lines = Math.min(Math.max(query.lines ?? DEFAULT_LOG_LINES, 1), MAX_LOG_LINES);
    const target: Target = { service: shape.name, container };
    let text: string;
    try {
      text = await Runtime.fromConfig(setup.app().config()).logs(target, lines, { signal });
    } catch (error) {
      // The client went away: `kubectl logs` is killed (see [`dropped`]).
      if (signal.aborted) return dropped();
      throw error;
    }
    const body: Logs = { service: service.id(), container, text };
    return c.json(body);
  });

  // server.runtime.restart
  app.post("/api/v1/server/runtime/services/:service/restart", async (c) => {
    const actor = actorOf(c);
    const id = pathParam(c, "service");
    actor.require(ADMIN);
    const service = bundled(id);
    mayRollOut(setup);
    const action = `restart ${service.id()}`;
    launch(setup, action, (running) => upgrade.restart(running, service));
    return answer(setup.app().config(), c.req.raw.signal, 202);
  });

  return app;
}
