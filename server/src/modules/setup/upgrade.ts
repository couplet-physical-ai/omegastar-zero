//! Brings the bundled services in line with the current config and release when the server starts ready,
//! and whenever the config changes: identity roles for modules added since, pinned images, the domain,
//! public URLs, secrets and the push bouncer.
//!
//! Each service is started and waited for on its own, all at once, so a slow or broken one holds up only itself.
//! Sign-in (identity roles and the public URL in Keycloak) is brought up to date as soon as Keycloak is healthy.

import { type AppState, type Config, type HttpClient, logger } from "../../core/index.ts";
import type { Applied, Policy } from "../../lib/runtime/index.ts";
import { Kind, Notification } from "../notify/index.ts";
import { zulipStarted } from "./driver.ts";
import { SetupError } from "./error.ts";
import type { Setup } from "./machine.ts";
import { chatPushEnv, followPublicUrl, identityBootstrap } from "./peers.ts";
import * as runtimeApi from "./runtime_api.ts";
import * as services from "./services.ts";
import { Bundled, type ServiceEnv, type WaitOptions } from "./services.ts";
import { tellAdmins } from "./update/store.ts";

const log = logger("omz_setup::upgrade");

/// How often the start-up reconcile is tried, and how long apart:
/// the runtime may still be starting, as when K3s restarts with the server.
const ATTEMPTS = 10;
const RETRY_AFTER_MS = 30_000;
/// The rollout the start-up reconcile shows as in `server.runtime.show`.
const START = "start";

/// What bringing the services up calls: the cluster, Keycloak and the database. `CALLS` in the server; a test
/// passes stand-ins.
export interface Calls {
  /// What the containers are configured with, the push bouncer's settings included.
  env(setup: Setup): Promise<ServiceEnv>;
  start(config: Config, service: Bundled, env: ServiceEnv, policy: Policy): Promise<Applied>;
  /// One health check, for a service the runtime kept.
  answers(http: HttpClient, config: Config, service: Bundled): Promise<boolean>;
  waitHealthy(http: HttpClient, config: Config, service: Bundled, options?: WaitOptions): Promise<void>;
  identityBootstrap(app: AppState): Promise<void>;
  followPublicUrl(app: AppState, url: string): Promise<void>;
  zulipStarted(setup: Setup, externalHost: string): Promise<void>;
  /// Tells every admin, in their inbox, apps and phones.
  tellAdmins(app: AppState, title: string, body: string): Promise<void>;
}

export const CALLS: Calls = {
  env: (setup) => serviceEnv(setup),
  start: (config, service, env, policy) => services.start(config, service, env, policy),
  answers: (http, config, service) => services.answers(http, config, service),
  waitHealthy: (http, config, service, options) => services.waitHealthy(http, config, service, options),
  identityBootstrap: (app) => identityBootstrap(app),
  followPublicUrl: (app, url) => followPublicUrl(app, url),
  zulipStarted: (setup, externalHost) => zulipStarted(setup, externalHost),
  tellAdmins: (app, title, body) => tellAdmins(app, notice(title, body)),
};

/// How `run` tries: `CALLS`, `ATTEMPTS` times, `RETRY_AFTER_MS` apart, unless a test says otherwise.
export interface RunOptions {
  calls?: Calls | undefined;
  attempts?: number | undefined;
  retryAfterMs?: number | undefined;
}

/// Runs `work`, turning what Rust's `?` converted into a `SetupError`.
async function setupCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw SetupError.from(error);
  }
}

/// `undefined` for success, else the failure as a `SetupError`.
async function outcomeOf(work: () => Promise<void>): Promise<SetupError | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return SetupError.from(error);
  }
}

/// Runs in the background; a failure is logged and tried again a few times, then on the next start.
/// The attempts show as the rollout `start` in `server.runtime.show`.
/// Between attempts the rollout gives up its turn,
/// so a restart or reconcile an admin asks for runs then instead of after every attempt.
/// When the last attempt fails, the admins get a notice.
export async function run(setup: Setup, options: RunOptions = {}): Promise<void> {
  const calls = options.calls ?? CALLS;
  const attempts = options.attempts ?? ATTEMPTS;
  const retryAfterMs = options.retryAfterMs ?? RETRY_AFTER_MS;
  for (let attempt = 1; ; attempt += 1) {
    await runtimeApi.awaitTurn(START);
    const outcome = await outcomeOf(() => bringUp(setup, calls));
    if (outcome === undefined) {
      runtimeApi.finish(undefined);
      return;
    }
    log.warn("cannot bring the services up to date", { attempt, error: outcome.chain() });
    if (attempt >= attempts) {
      runtimeApi.finish(outcome);
      await giveUp(setup, calls, outcome, attempts);
      return;
    }
    const seconds = Math.round(retryAfterMs / 1000);
    runtimeApi.pause(`attempt ${attempt} of ${attempts} failed, the next starts in ${seconds} s: ${outcome.chain()}`);
    await Bun.sleep(retryAfterMs);
  }
}

/// Tells the admins that the services did not come up; a failure to tell them is only logged.
async function giveUp(setup: Setup, calls: Calls, outcome: SetupError, attempts: number): Promise<void> {
  const what = outcome.chain().split("\n")[0] ?? "";
  const body =
    `${what}. The server tried ${attempts} times and tries again at its next start. ` +
    "Run omzero server runtime show to see each service, and omzero server runtime reconcile to try again now.";
  try {
    await calls.tellAdmins(setup.app(), "The bundled services did not start", body);
  } catch (error) {
    log.warn("cannot tell the admins", { error: SetupError.from(error).chain() });
  }
}

/// The notice the admins get when the start-up reconcile gives up.
function notice(title: string, body: string): Notification {
  return { ...Notification.new(Kind.ServerUpdate, title, body, "/settings/server"), thread: "server.runtime" };
}

/// Every service at once.
/// Sign-in is brought up to date as soon as Keycloak is healthy, without waiting for the others.
async function bringUp(setup: Setup, calls: Calls): Promise<void> {
  const env = await calls.env(setup);
  const progress = liveNotes();
  const signIn = async (): Promise<void> => {
    await bring(setup, calls, env, Bundled.Keycloak, progress);
    await setupCall(() => calls.identityBootstrap(setup.app()));
    await setupCall(() => calls.followPublicUrl(setup.app(), setup.public().baseUrl));
  };
  await settleAll([
    signIn(),
    bring(setup, calls, env, Bundled.Vaultwarden, progress),
    bring(setup, calls, env, Bundled.Zulip, progress),
  ]);
}

/// Applies the current config (domain, public URLs, secrets, pinned images, push bouncer) to every bundled service.
/// Replaces only the services whose spec differs.
/// It pulls new images first and waits until each is healthy.
/// The services are handled at once, each on its own.
/// Data lives in the database and in K3s volume claims, so it survives.
export async function reconcile(setup: Setup, options: { calls?: Calls | undefined } = {}): Promise<void> {
  const calls = options.calls ?? CALLS;
  const env = await calls.env(setup);
  const progress = liveNotes();
  await settleAll(Bundled.ALL.map((service) => bring(setup, calls, env, service, progress)));
}

/// Starts or replaces `service` as needed and waits until it is healthy.
/// A service the runtime kept as it was needs one health check; only when that fails does it wait for its rollout.
/// Zulip's first start after a replacement resets its role's search path.
async function bring(setup: Setup, calls: Calls, env: ServiceEnv, service: Bundled, progress: Live): Promise<Applied> {
  const config = setup.app().config();
  const http = setup.app().http();
  const applied = await calls.start(config, service, env, "IfChanged");
  const healthy = applied === "Kept" && (await calls.answers(http, config, service));
  if (!healthy) {
    await calls.waitHealthy(http, config, service, { progress: (detail) => progress(service, detail) });
  }
  progress(service, undefined);
  if (service === Bundled.Zulip && applied === "Created") {
    await calls.zulipStarted(setup, env.public.host);
  }
  log.info("service matches the current settings", { service: service.name(), applied });
  return applied;
}

/// Waits for every one of `work`; then fails with the first failure in the order given, logging the others.
async function settleAll(work: readonly Promise<unknown>[]): Promise<void> {
  const outcomes = await Promise.allSettled(work);
  const failures = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [SetupError.from(outcome.reason)] : []));
  for (const other of failures.slice(1)) {
    log.warn("cannot bring a service up to date", { error: other.chain() });
  }
  const first = failures[0];
  if (first !== undefined) {
    throw first;
  }
}

/// Hears what a service's wait waits for, or `undefined` once it is healthy.
type Live = (service: Bundled, detail: string | undefined) => void;

/// Shows what each service still waits for in the running rollout's detail (`server.runtime.show`).
function liveNotes(): Live {
  const waits = new Map<Bundled, string>();
  return (service, detail) => {
    if (detail === undefined) {
      waits.delete(service);
    } else {
      waits.set(service, detail);
    }
    runtimeApi.live([...waits].map(([one, text]) => `${one.name()}: ${text}`).join("; "));
  };
}

/// Replaces one bundled service even when its settings are unchanged, keeping its data, and waits until it is healthy.
export async function restart(setup: Setup, service: Bundled): Promise<void> {
  const config = setup.app().config();
  const env = await serviceEnv(setup);
  const progress = liveNotes();
  await services.start(config, service, env, "Always");
  await services.waitHealthy(setup.app().http(), config, service, { progress: (detail) => progress(service, detail) });
  if (service === Bundled.Zulip) {
    await zulipStarted(setup, env.public.host);
  }
}

async function serviceEnv(setup: Setup): Promise<ServiceEnv> {
  const env = setup.serviceEnv();
  env.push = await setupCall(() => chatPushEnv(setup.app()));
  return env;
}
