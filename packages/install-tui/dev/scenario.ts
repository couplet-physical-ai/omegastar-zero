/**
 * A realistic install, as a function of time: what the daemon's setup state looks like `t` seconds in.
 * Mirrors server/src/modules/setup: step order and labels, the `<image> X of Y MB` pull detail, `needs`, done details.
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

/** Image short names as the daemon reports them, with sizes in MB. */
const IMAGES: [string, number][] = [
  ["keycloak", 452],
  ["server", 96],
  ["docker-zulip", 1184],
  ["redis", 17],
  ["memcached", 5],
  ["rabbitmq", 108],
];
const TOTAL = IMAGES.reduce((sum, [, size]) => sum + size, 0);

/** Download speed in MB/s: uneven, like a real registry. */
const speed = (t: number): number => 25 + 7 * Math.sin(t / 3.3) + 3.5 * Math.sin(t / 1.1 + 1) + (t > 30 && t < 38 ? -12 : 0);

const STEP = 0.05;
const bytesAt: number[] = [0];
for (let i = 1; bytesAt[bytesAt.length - 1]! < TOTAL; i += 1) bytesAt.push(bytesAt[i - 1]! + speed(i * STEP) * STEP);
/** When the downloads finish. */
export const PULLED = (bytesAt.length - 1) * STEP;
const fetchedAt = (t: number): number => Math.min(TOTAL, bytesAt[Math.min(bytesAt.length - 1, Math.floor(t / STEP))] ?? TOTAL);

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

function pullDetail(fetched: number): { detail: string; progress: number } {
  let before = 0;
  for (const [name, size] of IMAGES) {
    if (fetched < before + size || name === IMAGES[IMAGES.length - 1]![0]) {
      const own = Math.max(0, Math.min(size, fetched - before));
      return { detail: `${name} ${Math.ceil(own)} of ${size} MB`, progress: Math.floor((fetched * 100) / TOTAL) };
    }
    before += size;
  }
  return { detail: "", progress: 100 };
}

const within = (t: number, [from, to]: [number, number]) => t >= from && t < to;

export function stateAt(t: number, kind: Kind, code: string): SetupState {
  const line = timeline();
  const steps = LABELS.map(([id, label]) => step(id, label));
  const set = (id: string, status: StepStatus, progress = 0, detail = "") => {
    const found = steps.find((candidate) => candidate.id === id);
    if (found) Object.assign(found, { status, progress, detail });
  };
  if (t < PULLED) set("images", "running", pullDetail(fetchedAt(t)).progress, pullDetail(fetchedAt(t)).detail);
  else set("images", "done", 100, `${IMAGES.length} images, ${TOTAL} MB`);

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
