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
