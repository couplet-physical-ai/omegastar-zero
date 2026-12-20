// Turning the meeting service on and off with the domain, and reading its state.

import { createSocket } from "node:dgram";

import { z } from "zod";

import { type AppState, type IpAddr, logger, parseIpAddr, settings, type SocketAddr } from "../../core/index.ts";
import { type Applied, type Endpoint, type Health, Policy, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { setVideoCalls } from "../chat/index.ts";
import { type DomainService, domain, endpoints as setupEndpoints, hostnames, running, type Setup, SetupError } from "../setup/index.ts";
import { MeetError } from "./error.ts";
import * as firewall from "./firewall.ts";
import * as live from "./live.ts";
import * as pod from "./pod.ts";
import { BRIDGE, COLIBRI, type Plan, WEB } from "./pod.ts";
import { Secrets } from "./secrets.ts";

const log = logger("omz_meet");

/** The module id (lib.rs `ID`), the service id in the domain flow and the permission prefix. */
const ID = "meet";

/** Settings key of [`Saved`]. */
export const STATE = "meet.state";
/** The service host prefix: meetings are at `meet.<domain>`. */
const PREFIX = "meet";
/** Long enough for the first image pull, in seconds. */
const STARTUP_SECONDS = 300;
/** Between two readiness checks, in milliseconds. */
const POLL_MS = 2000;
/** An address on no network; connecting a UDP socket to it only picks the outgoing interface. */
const ROUTE_PROBE: [string, number] = ["192.0.2.1", 9];

/** What the server keeps about meetings. */
export interface Saved {
  /** The domain meetings run under; `null` while they are off. */
  domain: string | null;
  /** Adds a TURN server on TCP 3478. */
  turn: boolean;
  /** Replaces the addresses the bridge advertises, such as a cloud server's public IP. */
  advertise_ips: IpAddr[];
}

const ip = z.string().transform((text, ctx): IpAddr => {
  const parsed = parseIpAddr(text);
  if (parsed === null) {
    ctx.addIssue({ code: "custom", message: "invalid IP address syntax" });
    return z.NEVER;
  }
  return parsed;
});

/** serde's derived `Deserialize` of [`Saved`]: `turn` and `advertise_ips` default; unknown fields are ignored. */
const SavedSchema = z
  .object({
    domain: z.string().nullable().optional(),
    turn: z.boolean().optional(),
    advertise_ips: z.array(ip).optional(),
  })
  .transform(
    (raw): Saved => ({ domain: raw.domain ?? null, turn: raw.turn ?? false, advertise_ips: raw.advertise_ips ?? [] }),
  );

export const Saved = {
  /** `Saved::default()`. */
  default(): Saved {
    return { domain: null, turn: false, advertise_ips: [] };
  },
  /** Reads a stored value as serde did; throws on a mismatch. */
  parse(value: unknown): Saved {
    return SavedSchema.parse(value);
  },
};

export async function saved(state: AppState): Promise<Saved> {
  return (await settings.get(state.db().sql, STATE, Saved.parse)) ?? Saved.default();
}

export async function save(state: AppState, kept: Saved): Promise<void> {
  await settings.set(state.db().sql, STATE, {
    domain: kept.domain,
    turn: kept.turn,
    advertise_ips: kept.advertise_ips,
  });
}

/** The addresses the bridge advertises: the saved ones, else the server's address and its outgoing one. */
export function advertise(kept: readonly IpAddr[], address: IpAddr, outgoing: IpAddr | null): IpAddr[] {
  if (kept.length > 0) {
    return [...kept];
  }
  const list = [address];
  if (outgoing !== null && outgoing !== address) {
    list.push(outgoing);
  }
  return list;
}

/** The address this host sends from to reach other networks, such as its LAN address behind a router. */
async function outgoingIp(): Promise<IpAddr | null> {
  const socket = createSocket("udp4");
  try {
    return await new Promise<IpAddr | null>((resolve) => {
      socket.once("error", () => resolve(null));
      socket.bind(0, "0.0.0.0", () => {
        // On failure Node calls the callback with the error (its types leave the argument out).
        socket.connect(ROUTE_PROBE[1], ROUTE_PROBE[0], (...args: unknown[]) => {
          if (args[0] !== undefined && args[0] !== null) {
            resolve(null);
            return;
          }
          try {
            const found = parseIpAddr(socket.address().address);
            resolve(found === null || found === "0.0.0.0" ? null : found);
          } catch {
            resolve(null);
          }
        });
      });
    });
  } finally {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

/** The address of the port named `name`. */
export function endpoint(list: readonly Endpoint[], name: string): SocketAddr | null {
  return list.find((found) => found.name === name)?.addr ?? null;
}

/**
 * Waits for the web app and bridge to answer. An aborted `signal` cancels the wait and its probes.
 * Axum drops the handler future when the enabling admin's request disconnects.
 */
async function waitReady(state: AppState, runtime: Runtime, spec: ServiceSpec, signal?: AbortSignal): Promise<void> {
  const deadline = performance.now() + STARTUP_SECONDS * 1000;
  for (;;) {
    signal?.throwIfAborted();
    let found: Endpoint[];
    try {
      found = await runtime.endpoints(spec, { signal });
    } catch (error) {
      throw MeetError.from(error);
    }
    const web = endpoint(found, WEB);
    const colibri = endpoint(found, COLIBRI);
    if (
      web !== null &&
      colibri !== null &&
      (await live.answers(state.http(), web, "/", signal)) &&
      (await live.answers(state.http(), colibri, "/about/health", signal))
    ) {
      return;
    }
    signal?.throwIfAborted();
    if (performance.now() >= deadline) {
      throw MeetError.setup(
        new SetupError({
          kind: "Unhealthy",
          service: pod.SERVICE,
          seconds: STARTUP_SECONDS,
          logs: `\n${await runtime.logs(BRIDGE, 20, { signal })}`,
        }),
      );
    }
    await sleep(POLL_MS, signal);
  }
}

/** `tokio::time::sleep` that a dropped future cuts short: rejects with the signal's reason when it aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return Bun.sleep(ms);
  return new Promise((resolve, reject) => {
    const done = (): void => {
      signal.removeEventListener("abort", aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
  });
}

/** Points chat's video call button at the redirector, or turns it off; chat may be off, so failures only warn. */
async function chatButton(state: AppState, onDomain: string | null, signal?: AbortSignal): Promise<void> {
  const url = onDomain === null ? null : `https://${onDomain}/meet`;
  try {
    await setVideoCalls(state, url, signal);
  } catch (error) {
    log.warn("cannot set the chat video call button", { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Starts the pod for `plan` and waits until it answers. */
async function start(state: AppState, plan: Plan, signal?: AbortSignal): Promise<ServiceSpec> {
  const secrets = Secrets.loadOrCreate(state.config().dataDir);
  const runtime = Runtime.fromConfig(state.config());
  const spec = pod.spec(plan, secrets);
  let applied: Applied;
  try {
    applied = await runtime.ensure(spec, Policy.IfChanged, { signal });
  } catch (error) {
    throw MeetError.from(error);
  }
  log.info("meetings starting", { applied, domain: plan.domain });
  await waitReady(state, runtime, spec, signal);
  return spec;
}

/**
 * Starts the meeting pod for `domain`, serves it at `meet.<domain>`, and saves the enabled state.
 * The request's `signal` aborts on client disconnect. Axum drops the handler future in that case.
 * The start-up pass passes no signal because Rust spawned it.
 */
export async function turnOn(state: AppState, onDomain: string, address: IpAddr, signal?: AbortSignal): Promise<void> {
  try {
    const kept = await saved(state);
    const plan: Plan = {
      domain: onDomain,
      advertise: advertise(kept.advertise_ips, address, await outgoingIp()),
      turn: kept.turn,
    };
    const spec = await start(state, plan, signal);
    await setupEndpoints.serveOnHost(state, ID, PREFIX, spec, WEB, { signal });
    kept.domain = onDomain;
    await save(state, kept);
    await chatButton(state, onDomain, signal);
    log.info("meetings on", { domain: onDomain });
  } catch (error) {
    throw MeetError.from(error);
  }
}

/** Removes the meeting pod and its service host and remembers it is off. `signal` as for [`turnOn`]. */
export async function turnOff(state: AppState, signal?: AbortSignal): Promise<void> {
  try {
    const runtime = Runtime.fromConfig(state.config());
    await runtime.remove(pod.names(), { signal });
    await hostnames.unregister(state, ID);
    const kept = await saved(state);
    kept.domain = null;
    await save(state, kept);
    await chatButton(state, null, signal);
    log.info("meetings off");
  } catch (error) {
    throw MeetError.from(error);
  }
}

/** The runtime's view of the pod, or `null` when it cannot be asked. */
export async function health(state: AppState): Promise<Health | null> {
  try {
    return await Runtime.fromConfig(state.config()).health(pod.names());
  } catch {
    return null;
  }
}

/** Where the daemon reaches the pod's ports. */
export async function endpoints(state: AppState): Promise<Endpoint[]> {
  try {
    return await Runtime.fromConfig(state.config()).endpoints(pod.names());
  } catch {
    return [];
  }
}

/** Meetings in the domain flow. */
export class Meet implements DomainService {
  id(): string {
    return domain.MEET;
  }

  label(): string {
    return "Meetings";
  }

  async enabled(setup: Setup): Promise<boolean> {
    try {
      return (await saved(setup.app())).domain !== null;
    } catch {
      return false;
    }
  }

  async check(setup: Setup, _domain: string): Promise<string[]> {
    let kept: Saved;
    try {
      kept = await saved(setup.app());
    } catch {
      kept = Saved.default();
    }
    const probe = await firewall.probe(await health(setup.app()));
    return firewall.advice(probe, firewall.Turn.from(kept.turn));
  }

  async enable(setup: Setup, onDomain: string): Promise<void> {
    try {
      await turnOn(setup.app(), onDomain, setup.address());
    } catch (error) {
      throw MeetError.from(error).toSetupError();
    }
  }

  async disable(setup: Setup): Promise<void> {
    try {
      await turnOff(setup.app());
    } catch (error) {
      throw MeetError.from(error).toSetupError();
    }
  }
}

let started = false;

/**
 * Adds Meetings to the domain flow. Once the server runs, it brings the pod in line with the saved state:
 * started again after a restart or an upgrade, or removed when the domain went away.
 */
export function register(): void {
  domain.addService(new Meet());
  if (started) {
    return;
  }
  const setup = running();
  if (setup === null || setup === undefined) {
    return;
  }
  started = true;
  void (async () => {
    const state = setup.app();
    let kept: Saved;
    try {
      kept = await saved(state);
    } catch {
      return;
    }
    const current = setup.currentDomain();
    try {
      if (kept.domain !== null && current !== null && current !== undefined) {
        await turnOn(state, current, setup.address());
      } else if (kept.domain !== null) {
        await turnOff(state);
      }
    } catch (error) {
      log.warn("cannot bring meetings in line at start-up", { error: MeetError.from(error).chain() });
    }
  })();
}
