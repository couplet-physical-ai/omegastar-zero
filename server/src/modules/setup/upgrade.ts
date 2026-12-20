//! Brings the bundled services in line with the current config and release when the server starts ready,
//! and whenever the config changes: identity roles for modules added since, pinned images, the domain,
//! public URLs, secrets and the push bouncer.

import { logger } from "../../core/index.ts";
import type { Applied } from "../../lib/runtime/index.ts";
import { zulipStarted } from "./driver.ts";
import { SetupError } from "./error.ts";
import type { Setup } from "./machine.ts";
import { chatPushEnv, followPublicUrl, identityBootstrap } from "./peers.ts";
import * as runtimeApi from "./runtime_api.ts";
import * as services from "./services.ts";
import { Bundled, type ServiceEnv, waitHealthy } from "./services.ts";

const log = logger("omz_setup::upgrade");

/// How often the start-up reconcile is tried, and how long apart:
/// the runtime may still be starting, as when K3s restarts with the server.
const ATTEMPTS = 10;
const RETRY_AFTER_MS = 30_000;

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
/// The attempts show as one rollout, `start`, in `server.runtime.show`.
export async function run(setup: Setup): Promise<void> {
  const recording = runtimeApi.begin("start");
  let attempt = 1;
  let outcome: SetupError | undefined;
  for (;;) {
    outcome = await outcomeOf(() => bringUp(setup));
    if (outcome === undefined) break;
    log.warn("cannot bring the services up to date", { attempt, error: outcome.chain() });
    if (attempt === ATTEMPTS) break;
    if (recording) {
      runtimeApi.note(`attempt ${attempt} failed, trying again: ${outcome.chain()}`);
    }
    attempt += 1;
    await Bun.sleep(RETRY_AFTER_MS);
  }
  if (recording) {
    runtimeApi.finish(outcome);
  }
}

async function bringUp(setup: Setup): Promise<void> {
  await reconcile(setup);
  await setupCall(() => identityBootstrap(setup.app()));
  await setupCall(() => followPublicUrl(setup.app(), setup.public().baseUrl));
}

/// Applies the current config (domain, public URLs, secrets, pinned images, push bouncer) to every bundled service.
/// Replaces only the services whose spec differs, pulling new images first, and waits until each is healthy.
/// Data lives in the database and in K3s volume claims, so it survives.
export async function reconcile(setup: Setup): Promise<void> {
  const config = setup.app().config();
  const env = await serviceEnv(setup);
  const zulip = await startAll(setup, env);
  for (const service of Bundled.ALL) {
    await waitHealthy(setup.app().http(), config, service);
  }
  if (zulip === "Created") {
    await zulipStarted(setup, env.public.host);
  }
}

/// Starts or replaces each service as needed; answers what happened to the chat pod.
async function startAll(setup: Setup, env: ServiceEnv): Promise<Applied> {
  const config = setup.app().config();
  const keycloak = await services.start(config, Bundled.Keycloak, env, "IfChanged");
  const vaultwarden = await services.start(config, Bundled.Vaultwarden, env, "IfChanged");
  const zulip = await services.start(config, Bundled.Zulip, env, "IfChanged");
  log.info("services match the current settings", { keycloak, vaultwarden, zulip });
  return zulip;
}

/// Replaces one bundled service even when its settings are unchanged, keeping its data, and waits until it is healthy.
export async function restart(setup: Setup, service: Bundled): Promise<void> {
  const config = setup.app().config();
  const env = await serviceEnv(setup);
  await services.start(config, service, env, "Always");
  await waitHealthy(setup.app().http(), config, service);
  if (service === Bundled.Zulip) {
    await zulipStarted(setup, env.public.host);
  }
}

async function serviceEnv(setup: Setup): Promise<ServiceEnv> {
  const env = setup.serviceEnv();
  env.push = await setupCall(() => chatPushEnv(setup.app()));
  return env;
}
