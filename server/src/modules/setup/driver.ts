//! Runs the background steps in order, each as soon as the steps it depends on are done.

import { logger, OmzError, settings } from "../../core/index.ts";
import { type ImageState, type Policy, Runtime, images } from "../../lib/runtime/index.ts";
import { SetupError } from "./error.ts";
import { type Setup, Start } from "./machine.ts";
import { chatBootstrap, chatPushEnv, identityBootstrap, setPublicUrl, vaultBootstrap } from "./peers.ts";
import { saveDomain } from "./serverfile.ts";
import * as services from "./services.ts";
import { Bundled, waitHealthy } from "./services.ts";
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

/// Which background steps may start, given the step statuses.
export function runnable(status: (id: StepId) => Status, chosen: string | undefined): StepId[] {
  const done = (id: StepId) => status(id) === "done";
  const ready: [StepId, boolean][] = [
    ["images", true],
    ["keycloak", done("database") && done("images")],
    ["vaultwarden", done("database") && done("images")],
    ["zulip", done("database") && done("images")],
    ["identity", done("keycloak")],
    ["passwords", done("vaultwarden") && done("identity")],
    ["chat", done("zulip") && done("identity")],
    ["domain", chosen !== undefined && done("passwords") && done("chat")],
  ];
  return ready.filter(([id, isReady]) => isReady && status(id) === "pending").map(([id]) => id);
}

/// Starts every runnable step, then waits to be woken by a finished step or new input. Never returns.
export async function run(setup: Setup): Promise<never> {
  for (;;) {
    const state = setup.state();
    for (const id of runnable((step) => statusOf(state, step), setup.chosenDomain())) {
      switch (id) {
        case "images":
          launch(setup, id, imagesStep);
          break;
        case "keycloak":
          launch(setup, id, keycloak);
          break;
        case "vaultwarden":
          launch(setup, id, vaultwarden);
          break;
        case "zulip":
          launch(setup, id, zulip);
          break;
        case "identity":
          launch(setup, id, identity);
          break;
        case "passwords":
          launch(setup, id, passwords);
          break;
        case "chat":
          launch(setup, id, chat);
          break;
        case "domain":
          launch(setup, id, domain);
          break;
        default:
          break;
      }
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
  let pulled = 0;
  let byCluster = 0;
  for (const [done, image] of images.BUNDLED.entries()) {
    const detail = `${shortName(image)} on the K3s node`;
    setup.progress("images", percent(done, 6), detail);
    const state: ImageState = await setupCall(() => runtime.ensureImage(image));
    if (state === "Pulled") pulled += 1;
    else if (state === "ByCluster") byCluster += 1;
  }
  return k3sImagesDetail(pulled, byCluster);
}

export function k3sImagesDetail(pulled: number, byCluster: number): string {
  if (byCluster > 0) return `${byCluster} images left for the K3s node to pull`;
  return `${pulled} images pulled on the K3s node`;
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
  await waitHealthy(setup.app().http(), config, service);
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

async function keycloak(setup: Setup): Promise<string> {
  return start(setup, "keycloak", Bundled.Keycloak, "IfStopped");
}

async function vaultwarden(setup: Setup): Promise<string> {
  return start(setup, "vaultwarden", Bundled.Vaultwarden, "IfStopped");
}

async function zulip(setup: Setup): Promise<string> {
  return start(setup, "zulip", Bundled.Zulip, "IfStopped");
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
