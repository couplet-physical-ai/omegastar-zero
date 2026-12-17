import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent } from "@tauri-apps/plugin-updater";

import { inTauri } from "../api/tauri";

/** Where the app's update check stands; `progress` is 0..1, or null while the size is unknown. */
export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "current" }
  | { phase: "available"; version: string; notes: string }
  | { phase: "downloading"; version: string; progress: number | null }
  | { phase: "ready"; version: string }
  | { phase: "failed"; message: string };

/** What the updater reports while a download runs. */
export type UpdateEvent =
  | { kind: "check" }
  | { kind: "none" }
  | { kind: "found"; version: string; notes?: string }
  | { kind: "download" }
  | { kind: "progress"; download: DownloadEvent }
  | { kind: "installed" }
  | { kind: "error"; message: string };

/** Bytes seen so far and the expected total of a download. */
export interface Tally {
  total: number | null;
  done: number;
}

export const NO_BYTES: Tally = { total: null, done: 0 };

/** The tally after one download event. */
export function countBytes(tally: Tally, download: DownloadEvent): Tally {
  if (download.event === "Started") return { total: download.data.contentLength ?? null, done: 0 };
  if (download.event === "Progress") return { ...tally, done: tally.done + download.data.chunkLength };
  return tally;
}

/** The state after `event`; `tally` is the download so far, already counted with `countBytes`. */
export function nextUpdate(state: UpdateState, event: UpdateEvent, tally: Tally): UpdateState {
  switch (event.kind) {
    case "check":
      return { phase: "checking" };
    case "none":
      return { phase: "current" };
    case "found":
      return { phase: "available", version: event.version, notes: event.notes?.trim() ?? "" };
    case "error":
      return { phase: "failed", message: event.message };
    case "download":
      return "version" in state ? { phase: "downloading", version: state.version, progress: 0 } : state;
    case "installed":
      return "version" in state ? { phase: "ready", version: state.version } : state;
    case "progress": {
      if (state.phase !== "downloading") return state;
      const progress = event.download.event === "Finished" ? 1 : tally.total ? Math.min(1, tally.done / tally.total) : null;
      return { ...state, progress };
    }
  }
}

/** Whether this app can update itself: the desktop app; the web app follows its server and phones their stores. */
export function canSelfUpdate(tauri: boolean, userAgent: string): boolean {
  return tauri && !/Android|iPhone|iPad|iPod/.test(userAgent);
}

export const selfUpdates = (): boolean => canSelfUpdate(inTauri(), navigator.userAgent);

export const appVersion = (): Promise<string> => getVersion();

/** The running update, kept so "Restart" can install what "Download" fetched. */
let pending: Awaited<ReturnType<typeof check>> = null;

/** Asks GitHub Releases for a newer app. */
export async function checkForUpdate(emit: (event: UpdateEvent) => void): Promise<void> {
  emit({ kind: "check" });
  try {
    pending = await check({ timeout: 20_000 });
    emit(pending ? { kind: "found", version: pending.version, notes: pending.body } : { kind: "none" });
  } catch (failure) {
    emit({ kind: "error", message: failure instanceof Error ? failure.message : String(failure) });
  }
}

/** Downloads and installs the update found by `checkForUpdate`; the app restarts with `restartApp`. */
export async function installUpdate(emit: (event: UpdateEvent) => void): Promise<void> {
  if (!pending) return;
  emit({ kind: "download" });
  try {
    await pending.downloadAndInstall((download) => emit({ kind: "progress", download }));
    emit({ kind: "installed" });
  } catch (failure) {
    emit({ kind: "error", message: failure instanceof Error ? failure.message : String(failure) });
  }
}

export const restartApp = (): Promise<void> => relaunch();

/** How often the desktop app looks for a newer app: the server's default schedule. */
export const DESKTOP_CHECK_MS = 6 * 60 * 60_000;

/** One shared view of the app's updates, for Settings › About, the banner and the command palette. */
export function createDesktopUpdates(deps: {
  check: typeof checkForUpdate;
  install: typeof installUpdate;
  restart: () => Promise<void>;
}) {
  let state: UpdateState = { phase: "idle" };
  let tally = NO_BYTES;
  const listeners = new Set<() => void>();
  const emit = (event: UpdateEvent) => {
    if (event.kind === "download") tally = NO_BYTES;
    if (event.kind === "progress") tally = countBytes(tally, event.download);
    state = nextUpdate(state, event, tally);
    for (const listener of listeners) listener();
  };
  // Read through a function: the updater changes `state` while these methods await it.
  const phase = (): UpdateState["phase"] => state.phase;
  const busy = () => phase() === "checking" || phase() === "downloading";
  return {
    get: (): UpdateState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Asks for a newer app, unless it is already checking, downloading or waiting to restart. */
    async check(): Promise<void> {
      if (busy() || phase() === "ready") return;
      await deps.check(emit);
    },
    /** Update now: checks when nothing was found yet, downloads and installs, and restarts the app. */
    async updateNow(): Promise<void> {
      if (busy()) return;
      if (phase() === "ready") return deps.restart();
      if (phase() !== "available") await deps.check(emit);
      if (phase() !== "available") return;
      await deps.install(emit);
      if (phase() === "ready") await deps.restart();
    },
  };
}

export const desktopUpdates = createDesktopUpdates({ check: checkForUpdate, install: installUpdate, restart: restartApp });

let scheduled = false;

/** Checks at start and every few hours; runs once per app. */
export function scheduleDesktopUpdates(): void {
  if (scheduled || !selfUpdates()) return;
  scheduled = true;
  void desktopUpdates.check();
  setInterval(() => void desktopUpdates.check(), DESKTOP_CHECK_MS);
}
