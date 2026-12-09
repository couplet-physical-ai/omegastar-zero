import type { Need, SetupState, Step, StepStatus } from "./types";

/** One image download, read from the images step's `<name> <fetched> of <total> MB` detail. */
export interface Pull {
  name: string;
  /** Megabytes. */
  fetched: number;
  total: number;
  done: boolean;
  /** Megabytes per second over the last few seconds; null until two samples are a second apart. */
  speed: number | null;
  samples: [number, number][];
}

export type LogKind = "run" | "done" | "fail" | "wait" | "info";

export interface LogLine {
  at: number;
  kind: LogKind;
  text: string;
  /** Lines with the same key replace each other, so byte counts update one line. */
  key: string;
}

export type Link = "connecting" | "live" | "lost";

const PULL_DETAIL = /^(\S+) (\d+) of (\d+) MB$/;
const SPEED_WINDOW = 4;
const RATE_WINDOW = 30;
const LOG_LIMIT = 60;

/** Friendly names for image references whose last path segment says little. */
const IMAGE_NAMES: Record<string, string> = { server: "vaultwarden", "docker-zulip": "zulip" };

export const imageName = (name: string): string => IMAGE_NAMES[name] ?? name;

const NEED_TEXT: Record<Need, string> = {
  database: "the PostgreSQL connection string",
  domain: "a domain, or the choice to skip it",
  sso: "single sign-on settings, or the choice to skip them",
  admin: "the first admin account",
};

export const needText = (need: Need): string => NEED_TEXT[need];

const NEED_HINT: Record<Need, string> = {
  database: "enter the PostgreSQL connection string in the app",
  domain: "choose a domain in the app, or skip it",
  sso: "set up single sign-on in the app, or skip it",
  admin: "create the first admin account in the app",
};

/** What the person does next, for the step that waits on them. */
export const needHint = (need: Need): string => NEED_HINT[need];

/** Which step each input belongs to. */
export const NEED_STEP: Record<Need, string> = { database: "database", domain: "domain", sso: "sso", admin: "admin" };

/** How long each step usually takes, relative to the others: downloads dominate a first install. */
const WEIGHT: Record<string, number> = {
  images: 30,
  database: 4,
  keycloak: 10,
  vaultwarden: 5,
  zulip: 14,
  identity: 5,
  passwords: 3,
  chat: 4,
  domain: 8,
  sso: 8,
  admin: 9,
};

/** Progress of all steps weighted by their usual share of the time, 0-100; a done step counts as 100. */
export function overall(steps: readonly Step[]): number {
  const weight = (step: Step) => WEIGHT[step.id] ?? 5;
  const total = steps.reduce((sum, step) => sum + weight(step), 0);
  if (total === 0) return 0;
  return steps.reduce((sum, step) => sum + weight(step) * (step.status === "done" ? 100 : step.progress), 0) / total;
}

/** The failed step setup stopped on: nothing runs and the server asks for nothing that would retry it. */
export function stalledOn(state: SetupState): Step | null {
  if (state.done || state.steps.some((step) => step.status === "running")) return null;
  const failed = state.steps.find((step) => step.status === "failed");
  if (!failed) return null;
  if (state.needs && NEED_STEP[state.needs] === failed.id) return null;
  return failed;
}

export const isRunning = (state: SetupState | null): boolean => Boolean(state?.steps.some((step) => step.status === "running"));

/** Everything the screen shows that depends on more than the latest state: downloads, speeds, the activity log, rates. */
export class Tracker {
  state: SetupState | null = null;
  link: Link = "connecting";
  linkError = "";
  pulls: Pull[] = [];
  log: LogLine[] = [];
  /** When the first state arrived, and when setup finished. */
  startedAt: number | null = null;
  /** Whether the first state showed a fresh setup, so `doneAt - startedAt` is the whole install. */
  fromStart = false;
  doneAt: number | null = null;
  /** Seconds during which at least one step was running. */
  busySeconds = 0;
  private busySince: number | null = null;
  private rate: [number, number][] = [];

  /** Takes a new state at time `now` (seconds). */
  ingest(next: SetupState, now: number): void {
    const prev = this.state;
    if (this.startedAt === null) {
      this.startedAt = now;
      this.fromStart = next.steps.every((step) => step.status !== "done");
    }
    this.trackBusy(isRunning(next), now);
    this.trackPulls(prev, next, now);
    this.logChanges(prev, next, now);
    if (next.done && this.doneAt === null) this.doneAt = now;
    if (!next.done) this.doneAt = null;
    this.trackRate(next, now);
    this.state = next;
  }

  setLink(link: Link, error: string, now: number): void {
    if (link === this.link && error === this.linkError) return;
    const was = this.link;
    this.link = link;
    this.linkError = error;
    if (link === "lost") {
      this.trackBusy(false, now);
      this.rate = [];
      this.push({ at: now, kind: "wait", text: `lost the server${error ? `: ${error}` : ""}`, key: "link" });
    } else if (link === "live" && was === "lost") {
      this.push({ at: now, kind: "info", text: "reconnected to the server", key: "link" });
    }
  }

  /** Busy seconds up to `now`, counting a running stretch that is still open. */
  busyAt(now: number): number {
    return this.busySeconds + (this.busySince === null ? 0 : now - this.busySince);
  }

  /** How long the whole install took, when this screen saw it from the start. */
  installTime(): number | null {
    return this.fromStart && this.startedAt !== null && this.doneAt !== null ? this.doneAt - this.startedAt : null;
  }

  /** Seconds until the running work ends at the recent pace; null while setup waits or the pace is unknown. */
  eta(): number | null {
    const state = this.state;
    if (!state || state.needs || state.done || !isRunning(state) || this.link !== "live") return null;
    const first = this.rate[0];
    const last = this.rate.at(-1);
    if (!first || !last || last[0] - first[0] < 8) return null;
    const speed = (last[1] - first[1]) / (last[0] - first[0]);
    if (speed <= 0.01) return null;
    return (100 - last[1]) / speed;
  }

  /** Megabytes downloaded so far and the estimated total, from the images step's share of all bytes. */
  downloads(): { fetched: number; total: number | null; speed: number | null } {
    const fetched = this.pulls.reduce((sum, pull) => sum + (pull.done ? pull.total : pull.fetched), 0);
    const images = this.state?.steps.find((step) => step.id === "images");
    const current = this.pulls.find((pull) => !pull.done);
    let total: number | null = null;
    if (images?.status === "done" || !current) total = fetched;
    else if (images && images.progress >= 1) total = Math.max(fetched, (fetched * 100) / images.progress);
    return { fetched, total, speed: current?.speed ?? null };
  }

  private trackBusy(busy: boolean, now: number): void {
    if (busy && this.busySince === null) this.busySince = now;
    if (!busy && this.busySince !== null) {
      this.busySeconds += now - this.busySince;
      this.busySince = null;
    }
  }

  private trackRate(state: SetupState, now: number): void {
    if (state.needs || state.done || !isRunning(state)) {
      this.rate = [];
      return;
    }
    this.rate.push([now, overall(state.steps)]);
    this.rate = this.rate.filter(([at]) => now - at <= RATE_WINDOW);
  }

  private trackPulls(prev: SetupState | null, next: SetupState, now: number): void {
    const step = next.steps.find((candidate) => candidate.id === "images");
    const before = prev?.steps.find((candidate) => candidate.id === "images");
    if (!step) return;
    if (before && step.progress + 5 < before.progress) this.pulls = [];
    if (step.status === "done") {
      for (const pull of this.pulls) this.finish(pull);
      return;
    }
    const match = PULL_DETAIL.exec(step.detail);
    if (!match || step.status !== "running") return;
    const [, name = "", fetchedText = "0", totalText = "0"] = match;
    const fetched = Number(fetchedText);
    const total = Number(totalText);
    let pull = this.pulls.find((candidate) => candidate.name === name);
    if (!pull) {
      for (const other of this.pulls) this.finish(other);
      pull = { name, fetched: 0, total, done: false, speed: null, samples: [] };
      this.pulls.push(pull);
    }
    pull.fetched = fetched;
    pull.total = Math.max(total, fetched);
    pull.samples.push([now, fetched]);
    const recent = pull.samples.filter(([at]) => now - at <= SPEED_WINDOW);
    pull.samples = recent.length >= 2 ? recent : pull.samples.slice(-2);
    const first = pull.samples[0];
    const last = pull.samples.at(-1);
    if (first && last && last[0] - first[0] >= 1) pull.speed = Math.max(0, (last[1] - first[1]) / (last[0] - first[0]));
  }

  private finish(pull: Pull): void {
    pull.done = true;
    pull.fetched = pull.total;
    pull.speed = null;
  }

  private push(line: LogLine): void {
    const last = this.log.at(-1);
    if (last && last.key === line.key && line.kind === last.kind) this.log[this.log.length - 1] = line;
    else this.log.push(line);
    if (this.log.length > LOG_LIMIT) this.log = this.log.slice(-LOG_LIMIT);
  }

  private logChanges(prev: SetupState | null, next: SetupState, now: number): void {
    if (!prev) {
      this.push({ at: now, kind: "info", text: "connected to the server", key: "link" });
    }
    for (const step of next.steps) {
      const before = prev?.steps.find((candidate) => candidate.id === step.id);
      const status: StepStatus = before?.status ?? "pending";
      const withDetail = (text: string) => (step.detail ? `${text} · ${step.detail}` : text);
      const pull = step.id === "images" ? PULL_DETAIL.exec(step.detail) : null;
      const pullBefore = before?.id === "images" ? PULL_DETAIL.exec(before.detail) : null;
      if (step.status === "running" && pull && pull[1] !== pullBefore?.[1]) {
        this.push({ at: now, kind: "run", text: `pulling ${imageName(pull[1] ?? "")} · ${pull[3]} MB`, key: `pull:${pull[1]}` });
        continue;
      }
      if (step.status !== status || !prev) {
        if (step.status === "running") this.push({ at: now, kind: "run", text: withDetail(step.label), key: `${step.id}:run` });
        else if (step.status === "done" && prev) this.push({ at: now, kind: "done", text: withDetail(step.label), key: `${step.id}:done` });
        else if (step.status === "failed") this.push({ at: now, kind: "fail", text: withDetail(step.label), key: `${step.id}:failed` });
        continue;
      }
      if (step.status === "running" && !pull && step.detail !== before?.detail) {
        this.push({ at: now, kind: "run", text: withDetail(step.label), key: `${step.id}:run` });
      }
    }
    if (next.needs && next.needs !== prev?.needs) {
      this.push({ at: now, kind: "wait", text: `waiting for ${needText(next.needs)}`, key: `need:${next.needs}` });
    }
    if (next.done && !prev?.done) this.push({ at: now, kind: "done", text: "setup is complete", key: "done" });
  }
}
