// Every open tab follows the version its server runs.
// Answers carry it (`x-omz-version`), and `/healthz` says it.
// The tab asks `/healthz` every minute while it is visible, and when it comes back into view.
// Once the server stops answering (a restart), the tab asks every two seconds until it answers again.
//
// When the version changes, a web tab says so and reloads to the new bundle.
// Form drafts live in sessionStorage, so they survive, and an open dialog holds the reload until it closes.
// A bundle older than the server's API reloads at once.
// The desktop app keeps its own bundle and offers to update itself instead (../settings/updates.ts).
import { useSyncExternalStore } from "react";

import { api, listenToServer } from "../api/client";
import { inTauri } from "../api/tauri";

/** The version this bundle was built as (vite.config.ts); "" when unknown. */
export const BUNDLE_VERSION: string = typeof import.meta.env?.OMZ_VERSION === "string" ? import.meta.env.OMZ_VERSION : "";

/** How often a visible tab asks. */
export const POLL_MS = 60_000;
/** How often it asks while the server does not answer. */
export const RETRY_MS = 2_000;
/** How long it keeps asking that often. */
export const RETRY_FOR_MS = 10 * 60_000;
/** Coming back into view asks at most this often. */
export const FOCUS_MS = 15_000;
/** How long "reloading…" shows before the reload. */
export const RELOAD_DELAY_MS = 1_500;
/** The session key that stops a reload loop when the server keeps serving an older bundle. */
export const RELOADED_KEY = "omz.reloaded-for";

interface Parts {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parse(version: string): Parts | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ? match[4].split(".") : [] };
}

function comparePre(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const [x, y] = [a[i] ?? "", b[i] ?? ""];
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** Negative, zero or positive as semantic versioning orders `a` and `b`; null when either is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const [x, y] = [parse(a), parse(b)];
  if (!x || !y) return null;
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch || comparePre(x.pre, y.pre);
}

/** What a tab does about the server's version. */
export type Verdict =
  | { kind: "same" }
  /** The server changed version since the tab first heard from it. */
  | { kind: "updated"; from: string; to: string }
  /** This bundle is older than the server: its API may have moved on. */
  | { kind: "stale"; bundle: string; server: string };

/** The verdict on hearing `server`, for a tab built as `bundle` that first heard `first` (null before). */
export function verdict(bundle: string, first: string | null, server: string): Verdict {
  if (first !== null && server !== first) return { kind: "updated", from: first, to: server };
  const order = compareVersions(bundle, server);
  if (order !== null && order < 0) return { kind: "stale", bundle, server };
  return { kind: "same" };
}

export interface ServerVersionState {
  /** The version the server runs, as last heard. */
  server: string | null;
  /** The version it ran when this tab first heard from it. */
  first: string | null;
  /** Set while the tab is about to reload: why. */
  reloading: Verdict | null;
  /** The server does not answer right now (most often a restart). */
  away: boolean;
}

interface Deps {
  /** The desktop app keeps its bundle. */
  desktop: () => boolean;
  /** Dev server: never reloads on its own. */
  dev: boolean;
  session: Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
  later: (run: () => void, ms: number) => void;
  /** True while a dialog is open: the reload waits for it, so what the person is typing stays on screen. */
  busy?: () => boolean;
}

/** One tab's view of the server's version; `deps` stand in for the browser in tests. */
export function createServerVersion(deps: Deps) {
  let state: ServerVersionState = { server: null, first: null, reloading: null, away: false };
  const listeners = new Set<() => void>();
  const set = (next: Partial<ServerVersionState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const reloadFor = (why: Verdict, server: string) => {
    if (deps.desktop() || deps.dev || state.reloading) return;
    if (why.kind === "stale" && deps.session.getItem(RELOADED_KEY) === server) return;
    deps.session.setItem(RELOADED_KEY, server);
    set({ reloading: why });
    const when = () => (deps.busy?.() ? deps.later(when, RELOAD_DELAY_MS) : deps.reload());
    deps.later(when, RELOAD_DELAY_MS);
  };
  return {
    get: (): ServerVersionState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The server answered as `version`. */
    heard(version: string | null | undefined): void {
      if (!version) return;
      const why = verdict(BUNDLE_VERSION && !deps.desktop() ? BUNDLE_VERSION : "", state.first, version);
      if (state.server !== version || state.away || state.first === null) {
        set({ server: version, first: state.first ?? version, away: false });
      }
      if (why.kind !== "same") reloadFor(why, version);
    },
    /** The server did not answer. */
    lost(): void {
      if (!state.away) set({ away: true });
    },
  };
}

const store = createServerVersion({
  desktop: inTauri,
  dev: Boolean(import.meta.env?.DEV),
  session: typeof sessionStorage === "undefined" ? { getItem: () => null, setItem: () => undefined } : sessionStorage,
  reload: () => window.location.reload(),
  busy: () => typeof document !== "undefined" && document.querySelector("dialog[open], [role='dialog'][aria-modal='true']") !== null,
  later: (run, ms) => {
    setTimeout(run, ms);
  },
});

/** The server's version as this tab knows it. */
export function useServerVersion(): ServerVersionState {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

let retrying = false;
let lastAsked = 0;

async function ask(): Promise<boolean> {
  lastAsked = Date.now();
  try {
    const health = await api.get<{ version?: string }>("/healthz");
    store.heard(health?.version);
    return true;
  } catch {
    store.lost();
    return false;
  }
}

/** Asks every two seconds until the server answers, for a while; the failed asks do not start another round. */
export function askSoon(): void {
  if (retrying) return;
  retrying = true;
  const until = Date.now() + RETRY_FOR_MS;
  const step = () => {
    void ask().then((answered) => {
      if (!answered && Date.now() < until) {
        setTimeout(step, RETRY_MS);
      } else {
        retrying = false;
      }
    });
  };
  setTimeout(step, RETRY_MS);
}

let watching = false;

/** Starts following the server's version; runs once per tab. */
export function watchServerVersion(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  listenToServer({ version: (version) => store.heard(version), trouble: askSoon });
  void ask();
  setInterval(() => {
    if (document.visibilityState === "visible") void ask();
  }, POLL_MS);
  const onFocus = () => {
    if (document.visibilityState === "visible" && Date.now() - lastAsked >= FOCUS_MS) void ask();
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
}
