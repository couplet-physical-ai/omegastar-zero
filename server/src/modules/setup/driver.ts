//! Runs the background steps in order, each as soon as the steps it depends on are done.

import { Semaphore } from "async-mutex";

import { logger, OmzError, settings } from "../../core/index.ts";
import { type ImageState, type Policy, Runtime, images } from "../../lib/runtime/index.ts";
import { SetupError } from "./error.ts";
import { type Setup, Start } from "./machine.ts";
import { chatBootstrap, chatPushEnv, identityBootstrap, setPublicUrl, vaultBootstrap } from "./peers.ts";
import { saveDomain } from "./serverfile.ts";
import * as services from "./services.ts";
import { Bundled, type WaitOptions, waitHealthy } from "./services.ts";
import type { SetupState, Status, StepId } from "./state.ts";

const log = logger("omz_setup::driver");

/// Settings key the chat module reads Zulip's `EXTERNAL_HOST` from.
export const CHAT_EXTERNAL_HOST = "chat.external_host";

/// Runs `work`, turning what Rust's `?` converted into a `SetupError`.
async function setupCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw SetupError.from(error);
  }
}

/// `SetupState::status`: a step's status, pending when the state has no such step.
function statusOf(state: SetupState, id: StepId): Status {
  return state.steps.find((step) => step.id === id)?.status ?? "pending";
}

/// The steps the driver runs without input from a person.
export type Background = "images" | "keycloak" | "vaultwarden" | "zulip" | "identity" | "passwords" | "chat" | "domain";

/// What a background step does; it answers the step's detail.
export type Work = (setup: Setup) => Promise<string>;

/// How many images download at once.
export const PULL_CONCURRENCY = 3;

/// The images `service` runs. Its step starts once these are on the node, while other images still download.
export function imagesOf(service: Bundled): string[] {
  return service.shape().containers.map((container) => container.image);
}

/// Every bundled image, in the order the downloads start.
/// The three services' main images go first, so Keycloak and Vaultwarden start while the Zulip image, the largest,
/// still downloads. Zulip's small helpers follow.
export const PULL_ORDER: readonly string[] = [
  ...new Set([images.KEYCLOAK, images.VAULTWARDEN, images.ZULIP, ...images.BUNDLED]),
];

/// Which background steps may start, given the step statuses and the images already on the node.
export function runnable(
  status: (id: StepId) => Status,
  chosen: string | undefined,
  present: ReadonlySet<string> = new Set(),
): Background[] {
  const done = (id: StepId) => status(id) === "done";
  const startable = (service: Bundled) =>
    done("database") && (done("images") || imagesOf(service).every((image) => present.has(image)));
  const ready: [Background, boolean][] = [
    ["images", true],
    ["keycloak", startable(Bundled.Keycloak)],
    ["vaultwarden", startable(Bundled.Vaultwarden)],
    ["zulip", startable(Bundled.Zulip)],
    ["identity", done("keycloak")],
    ["passwords", done("vaultwarden") && done("identity")],
    ["chat", done("zulip") && done("identity")],
    ["domain", chosen !== undefined && done("passwords") && done("chat")],
  ];
  return ready.filter(([id, isReady]) => isReady && status(id) === "pending").map(([id]) => id);
}

/// What each background step runs on a server.
export const STEPS: Readonly<Record<Background, Work>> = {
  images: imagesStep,
  keycloak,
  vaultwarden,
  zulip,
  identity,
  passwords,
  chat,
  domain,
};

/// Starts every runnable step, then waits to be woken by a finished step, a downloaded image or new input.
/// Never returns. Tests pass stand-ins for `steps`.
export async function run(setup: Setup, steps: Readonly<Record<Background, Work>> = STEPS): Promise<never> {
  for (;;) {
    const state = setup.state();
    for (const id of runnable((step) => statusOf(state, step), setup.chosenDomain(), setup.presentImages())) {
      launch(setup, id, steps[id]);
    }
    await setup.woken();
  }
}

function launch(setup: Setup, id: StepId, work: (setup: Setup) => Promise<string>): void {
  if (!setup.begin(id, Start.Pending)) return;
  const task = async () => {
    let outcome: string | SetupError;
    try {
      outcome = await work(setup);
    } catch (error) {
      outcome = SetupError.from(error);
    }
    await setup.settle(id, outcome);
  };
  void task().catch((error: unknown) => {
    log.error("a setup step task failed", { step: id, error: String(error) });
  });
}

export function percent(done: number, total: number): number {
  if (total === 0) return 0;
  return Math.min(Math.floor((done * 100) / total), 100);
}

export function shortName(reference: string): string {
  const name = reference.slice(reference.lastIndexOf("/") + 1);
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(0, colon);
}

/// Pulls the images ahead on a K3s node; elsewhere the node pulls each when its pod starts.
async function imagesStep(setup: Setup): Promise<string> {
  const runtime = Runtime.fromConfig(setup.app().config());
  return pullImages(setup, (image) => runtime.ensureImage(image));
}

/// Pulls every image in `PULL_ORDER` with `pull`, `PULL_CONCURRENCY` at a time.
/// Each image is marked present as it lands, so a service starts as soon as its own images are there.
/// While downloads run, the detail names each one with its seconds so far, every second.
/// After a failed pull no new one starts, and the step fails once the running ones end.
export async function pullImages(
  setup: Setup,
  pull: (image: string) => Promise<ImageState>,
  now: () => number = Date.now,
): Promise<string> {
  const running = new Map<string, number>();
  let landed = 0;
  let pulled = 0;
  let byCluster = 0;
  let failure: { error: unknown } | undefined;
  const report = () => {
    if (running.size > 0) {
      setup.progress("images", percent(landed, PULL_ORDER.length), pullingDetail(running, now()));
    }
  };
  const one = async (image: string) => {
    if (failure !== undefined) return;
    running.set(image, now());
    report();
    try {
      const state = await pull(image);
      if (state === "Pulled") pulled += 1;
      else if (state === "ByCluster") byCluster += 1;
      landed += 1;
      setup.imagePresent(image);
    } catch (error) {
      failure ??= { error };
    } finally {
      running.delete(image);
    }
    report();
  };
  const ticker = setInterval(report, 1000);
  try {
    const slots = new Semaphore(PULL_CONCURRENCY);
    await Promise.all(PULL_ORDER.map((image) => slots.runExclusive(() => one(image))));
  } finally {
    clearInterval(ticker);
  }
  if (failure !== undefined) throw SetupError.from(failure.error);
  return k3sImagesDetail(pulled, byCluster);
}

/// The images step's detail while downloads run: `pulling keycloak 42s, docker-zulip 42s, server 3s`, each image
/// with the whole seconds since its download started. `running` maps each image to when it started, in ms.
export function pullingDetail(running: ReadonlyMap<string, number>, now: number): string {
  const each = [...running].map(([image, since]) => `${shortName(image)} ${Math.max(0, Math.floor((now - since) / 1000))}s`);
  return `pulling ${each.join(", ")}`;
}

export function k3sImagesDetail(pulled: number, byCluster: number): string {
  if (byCluster > 0) return `${byCluster} images left for the K3s node to pull`;
  return `${pulled} images pulled on the K3s node`;
}

/// What a service step's health wait reports: what the rollout waits for, such as a pod still being created.
export function healthWait(setup: Pick<Setup, "progress">, step: StepId): WaitOptions {
  return { progress: (detail) => setup.progress(step, 50, `waiting for the health check: ${detail}`) };
}

/// Starts `service` as `policy` says, reporting progress on `step`, and waits for its health check.
async function start(setup: Setup, step: StepId, service: Bundled, policy: Policy): Promise<string> {
  const config = setup.app().config();
  const env = setup.serviceEnv();
  if (service === Bundled.Zulip) {
    env.push = await setupCall(() => chatPushEnv(setup.app()));
  }
  await services.start(config, service, env, policy);
  setup.progress(step, 50, "waiting for the health check");
  await waitHealthy(setup.app().http(), config, service, healthWait(setup, step));
  if (service === Bundled.Zulip) {
    await zulipStarted(setup, env.public.host);
  }
  return `healthy at ${service.url(config)}`;
}

/// Zulip's first migration sets the role's default `search_path`; undo it so the role's other users keep theirs.
export async function zulipStarted(setup: Setup, externalHost: string): Promise<void> {
  const sql = await setupCall(async () => setup.app().db().sql);
  try {
    await sql.unsafe("ALTER ROLE CURRENT_USER RESET search_path");
  } catch (error) {
    throw new SetupError({ kind: "Core", source: OmzError.db(error) });
  }
  await setupCall(() => settings.set(sql, CHAT_EXTERNAL_HOST, externalHost));
}

/// Starts `service` for its setup step.
/// A Deployment found with the same fingerprint is kept, and one with another fingerprint is replaced.
/// The fingerprint covers every secret,
/// so a Deployment left by an earlier install, with that install's passwords and keys, never stays.
export function startService(setup: Setup, service: Bundled): Promise<string> {
  return start(setup, service.id(), service, "IfChanged");
}

async function keycloak(setup: Setup): Promise<string> {
  return startService(setup, Bundled.Keycloak);
}

async function vaultwarden(setup: Setup): Promise<string> {
  return startService(setup, Bundled.Vaultwarden);
}

async function zulip(setup: Setup): Promise<string> {
  return startService(setup, Bundled.Zulip);
}

async function identity(setup: Setup): Promise<string> {
  const url = setup.public().baseUrl;
  await setupCall(() => setPublicUrl(setup.app(), url));
  await setupCall(() => identityBootstrap(setup.app()));
  return `sign-in at ${url}`;
}

async function passwords(setup: Setup): Promise<string> {
  await setupCall(() => vaultBootstrap(setup.app()));
  return "vault ready";
}

async function chat(setup: Setup): Promise<string> {
  await setupCall(() => chatBootstrap(setup.app()));
  return "chat realm ready";
}

/// Moves every public URL to the domain and starts getting its certificate.
async function domain(setup: Setup): Promise<string> {
  const chosen = setup.chosenDomain();
  if (chosen === undefined) return "skipped";
  saveDomain(setup.configPath(), chosen);
  setup.announceDomain(chosen);
  setup.tls().resolver().setDomain(chosen);
  const url = setup.public().baseUrl;
  await setupCall(() => setPublicUrl(setup.app(), url));
  setup.progress("domain", 30, "restarting Vaultwarden");
  await start(setup, "domain", Bundled.Vaultwarden, "IfChanged");
  setup.progress("domain", 60, "restarting Zulip");
  await start(setup, "domain", Bundled.Zulip, "IfChanged");
  return `${url}; certificate requested from Let's Encrypt`;
}
