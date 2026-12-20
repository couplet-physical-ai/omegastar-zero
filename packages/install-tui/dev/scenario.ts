/**
 * A realistic install, as a function of time: what the daemon's setup state looks like `t` seconds in.
 * Mirrors server/src/modules/setup: step order and labels,
 * three image downloads at a time with the `pulling <image> <seconds>s, …` detail, `needs`, done details.
 */
import type { Need, SetupState, Step, StepStatus } from "../src/types";

export type Kind = "success" | "failure";

const LABELS: [string, string][] = [
  ["images", "Download service images"],
  ["database", "Connect the database"],
  ["keycloak", "Start Keycloak"],
  ["vaultwarden", "Start Vaultwarden"],
  ["zulip", "Start Zulip"],
  ["identity", "Set up sign-in"],
  ["passwords", "Set up Passwords"],
  ["chat", "Set up Chat"],
  ["domain", "Choose a domain"],
  ["sso", "Set up single sign-on"],
  ["admin", "Create the first admin"],
];

/** Image short names as the daemon reports them, in the order it starts them, with sizes in MB. */
const IMAGES: [string, number][] = [
  ["keycloak", 452],
  ["server", 96],
  ["docker-zulip", 1184],
  ["memcached", 5],
  ["redis", 17],
  ["rabbitmq", 108],
];
/** Downloads at once, as the daemon runs them. */
const CONCURRENCY = 3;

/** Download speed in MB/s, shared by the running downloads: uneven, like a real registry. */
const speed = (t: number): number => 25 + 7 * Math.sin(t / 3.3) + 3.5 * Math.sin(t / 1.1 + 1) + (t > 30 && t < 38 ? -12 : 0);

/** When each download starts and ends, in seconds. */
const SPANS: [number, number][] = (() => {
  const STEP = 0.05;
  const spans: [number, number][] = IMAGES.map(() => [Infinity, Infinity]);
  const left = IMAGES.map(([, size]) => size);
  let next = 0;
  let t = 0;
  const running = new Set<number>();
  while (next < IMAGES.length || running.size > 0) {
    while (running.size < CONCURRENCY && next < IMAGES.length) {
      spans[next] = [t, Infinity];
      running.add(next);
      next += 1;
    }
    t += STEP;
    const share = (speed(t) * STEP) / running.size;
    for (const index of running) {
      left[index] = (left[index] ?? 0) - share;
      if ((left[index] ?? 0) <= 0) {
        spans[index] = [spans[index]?.[0] ?? 0, t];
        running.delete(index);
      }
    }
  }
  return spans;
})();
/** When the downloads finish. */
export const PULLED = Math.max(...SPANS.map(([, to]) => to));

export interface Timeline {
  /** When the person submits the database URL in the app. */
  database: number;
  keycloak: [number, number];
  vaultwarden: [number, number];
  zulip: [number, number];
  identity: [number, number];
  passwords: [number, number];
  chat: [number, number];
  domain: number;
  sso: number;
  admin: [number, number];
}

export function timeline(): Timeline {
  const db = Math.max(PULLED + 18, 92);
  const services = db + 5.5;
  const keycloak: [number, number] = [services, services + 24];
  const vaultwarden: [number, number] = [services, services + 7];
  const zulip: [number, number] = [services, services + 41];
  const identity: [number, number] = [keycloak[1], keycloak[1] + 6];
  const passwords: [number, number] = [identity[1], identity[1] + 4];
  const chat: [number, number] = [Math.max(zulip[1], identity[1]), Math.max(zulip[1], identity[1]) + 6];
  const domain = chat[1] + 8;
  const sso = domain + 5;
  const admin: [number, number] = [sso + 9, sso + 12];
  return { database: db, keycloak, vaultwarden, zulip, identity, passwords, chat, domain, sso, admin };
}

/** When the scenario ends: setup done, or the failure has settled. */
export function end(kind: Kind): number {
  const line = timeline();
  return kind === "success" ? line.admin[1] : line.passwords[1] + 8;
}

function step(id: string, label: string, status: StepStatus = "pending", progress = 0, detail = ""): Step {
  return { id, label, status, progress, detail };
}

/** The images step at `t`: the share of images done, and the running downloads with their whole seconds. */
function pullDetail(t: number): { detail: string; progress: number } {
  const landed = SPANS.filter(([, to]) => to <= t).length;
  const running = IMAGES.flatMap(([name], index) => {
    const [from, to] = SPANS[index] ?? [Infinity, Infinity];
    return from <= t && t < to ? [`${name} ${Math.floor(t - from)}s`] : [];
  });
  return { detail: running.length > 0 ? `pulling ${running.join(", ")}` : "", progress: Math.floor((landed * 100) / IMAGES.length) };
}

const within = (t: number, [from, to]: [number, number]) => t >= from && t < to;

export function stateAt(t: number, kind: Kind, code: string): SetupState {
  const line = timeline();
  const steps = LABELS.map(([id, label]) => step(id, label));
  const set = (id: string, status: StepStatus, progress = 0, detail = "") => {
    const found = steps.find((candidate) => candidate.id === id);
    if (found) Object.assign(found, { status, progress, detail });
  };
  if (t < PULLED) set("images", "running", pullDetail(t).progress, pullDetail(t).detail);
  else set("images", "done", 100, `${IMAGES.length} images pulled on the K3s node`);

  if (t >= line.database + 5.5) set("database", "done", 100, "PostgreSQL 16.6, database omz as omz");
  else if (t >= line.database) set("database", "running", 0);

  const service = (id: string, span: [number, number], healthy: string) => {
    if (t >= span[1]) set(id, "done", 100, healthy);
    else if (within(t, span)) set(id, "running", t - span[0] < 2.5 ? 10 : 50, t - span[0] < 2.5 ? "starting the container" : "waiting for the health check");
  };
  service("keycloak", line.keycloak, "healthy on 127.0.0.1:8180");
  service("vaultwarden", line.vaultwarden, "healthy on 127.0.0.1:8280");
  if (kind === "failure") {
    if (t >= line.zulip[0] + 14) set("zulip", "failed", 50, "zulip did not become healthy within 300 s: health check http://127.0.0.1:8380/health: connection refused (os error 111); the container exited with code 1: rabbitmq: unable to connect to epmd on port 4369");
    else if (t >= line.zulip[0]) set("zulip", "running", t - line.zulip[0] < 2.5 ? 10 : 50, t - line.zulip[0] < 2.5 ? "starting the container" : "waiting for the health check");
  } else service("zulip", line.zulip, "healthy on 127.0.0.1:8380");

  const quick = (id: string, span: [number, number], detail: string) => {
    if (t >= span[1]) set(id, "done", 100, detail);
    else if (within(t, span)) set(id, "running", Math.min(90, Math.round(((t - span[0]) / (span[1] - span[0])) * 100)));
  };
  quick("identity", line.identity, "sign-in at https://203.0.113.7:7443");
  quick("passwords", line.passwords, "vault ready");
  if (kind === "success") {
    quick("chat", line.chat, "chat realm ready");
    if (t >= line.domain) set("domain", "done", 100, "skipped");
    if (t >= line.sso) set("sso", "done", 100, "skipped");
    if (t >= line.admin[1]) set("admin", "done", 100, "admin ada@example.com");
    else if (t >= line.admin[0]) set("admin", "running", 0);
  }

  const status = (id: string) => steps.find((candidate) => candidate.id === id)?.status ?? "pending";
  const servicesReady = ["keycloak", "vaultwarden", "zulip", "identity", "passwords", "chat"].every((id) => status(id) === "done");
  let needs: Need | null = null;
  for (const [need, id] of [["database", "database"], ["domain", "domain"], ["sso", "sso"], ["admin", "admin"]] as [Need, string][]) {
    if (status(id) === "done") continue;
    if (id !== "database" && !servicesReady) break;
    needs = status(id) === "pending" || status(id) === "failed" ? need : null;
    break;
  }
  const phase = steps.find((candidate) => candidate.status !== "done")?.id ?? "done";
  return { phase, steps, needs, done: status("admin") === "done", pairing_code: code };
}
