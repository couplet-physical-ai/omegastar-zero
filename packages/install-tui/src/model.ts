import type { Need, SetupState, Step, StepStatus } from "./types";

/** One image download, read from the images step's `pulling <name> <seconds>s, …` detail. */
export interface Pull {
  name: string;
  /** Seconds since the download started, as the server last said. */
  seconds: number;
  done: boolean;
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

const PULL_DETAIL = /^pulling (\S+ \d+s(?:, \S+ \d+s)*)$/;
const PULL_ITEM = /^(\S+) (\d+)s$/;
const RATE_WINDOW = 30;
const LOG_LIMIT = 60;

/** Friendly names for image references whose last path segment says little. */
const IMAGE_NAMES: Record<string, string> = { server: "vaultwarden", "docker-zulip": "zulip" };

export const imageName = (name: string): string => IMAGE_NAMES[name] ?? name;

/** The downloads the images step's detail names, each with its seconds so far; null for any other detail. */
export function runningPulls(detail: string): { name: string; seconds: number }[] | null {
  const list = PULL_DETAIL.exec(detail)?.[1];
  if (list === undefined) return null;
  return list.split(", ").flatMap((item) => {
    const [, name, seconds] = PULL_ITEM.exec(item) ?? [];
    return name === undefined ? [] : [{ name, seconds: Number(seconds) }];
  });
}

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
    this.trackPulls(prev, next);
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

  /** How many image downloads finished and how many run now, of those this screen has seen. */
  downloads(): { done: number; running: number } {
    const done = this.pulls.filter((pull) => pull.done).length;
    return { done, running: this.pulls.length - done };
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

  /** Downloads the detail names run; one it stopped naming has finished. */
  private trackPulls(prev: SetupState | null, next: SetupState): void {
    const step = next.steps.find((candidate) => candidate.id === "images");
    const before = prev?.steps.find((candidate) => candidate.id === "images");
    if (!step) return;
    if (before && step.progress + 5 < before.progress) this.pulls = [];
    if (step.status === "done") {
      for (const pull of this.pulls) pull.done = true;
      return;
    }
    const running = step.status === "running" ? runningPulls(step.detail) : null;
    if (!running) return;
    for (const pull of this.pulls) if (!running.some((item) => item.name === pull.name)) pull.done = true;
    for (const { name, seconds } of running) {
      const pull = this.pulls.find((candidate) => candidate.name === name);
      if (pull) Object.assign(pull, { seconds, done: false });
      else this.pulls.push({ name, seconds, done: false });
    }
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
      const pulls = step.id === "images" && step.status === "running" ? runningPulls(step.detail) : null;
      const pullsBefore = before?.id === "images" && before.status === "running" ? (runningPulls(before.detail) ?? []) : [];
      const started = (pulls ?? []).filter((pull) => !pullsBefore.some((other) => other.name === pull.name));
      if (started.length > 0) {
        for (const pull of started) this.push({ at: now, kind: "run", text: `pulling ${imageName(pull.name)}`, key: `pull:${pull.name}` });
        continue;
      }
      if (step.status !== status || !prev) {
        if (step.status === "running") this.push({ at: now, kind: "run", text: withDetail(step.label), key: `${step.id}:run` });
        else if (step.status === "done" && prev) this.push({ at: now, kind: "done", text: withDetail(step.label), key: `${step.id}:done` });
        else if (step.status === "failed") this.push({ at: now, kind: "fail", text: withDetail(step.label), key: `${step.id}:failed` });
        continue;
      }
      if (step.status === "running" && !pulls && step.detail !== before?.detail) {
        this.push({ at: now, kind: "run", text: withDetail(step.label), key: `${step.id}:run` });
      }
    }
    if (next.needs && next.needs !== prev?.needs) {
      this.push({ at: now, kind: "wait", text: `waiting for ${needText(next.needs)}`, key: `need:${next.needs}` });
    }
    if (next.done && !prev?.done) this.push({ at: now, kind: "done", text: "setup is complete", key: "done" });
  }
}
