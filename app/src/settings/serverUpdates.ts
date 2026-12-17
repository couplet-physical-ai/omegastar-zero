// The `server.update.*` operations as the app reads them, and the words for each state of an update.
import { api } from "../api/client";

export type Phase = "checking" | "downloading" | "verifying" | "unpacking" | "restarting" | "health_check" | "rolling_back" | "finished";
export type Outcome = "done" | "rolled_back" | "failed";

export interface UpdateRun {
  id: string;
  phase: Phase;
  from: string;
  to: string;
  progress: number | null;
  detail: string;
  started_at: string;
  finished_at: string | null;
  outcome: Outcome | null;
}

export interface UpdateSettings {
  check: boolean;
  check_every_hours: number;
  auto_install: boolean;
  window: string;
}

export interface UpdateStatus {
  current: string;
  latest: { version: string; published_at: string | null; notes: string; notes_url: string | null } | null;
  available: boolean;
  installable: boolean;
  blocked: string | null;
  checked_at: string | null;
  check_error: string | null;
  next_check: string | null;
  source: string;
  self_update: { supported: boolean; reason: string | null };
  run: UpdateRun | null;
  settings: UpdateSettings;
}

const ROOT = "/api/v1/server/update";

export const updatesApi = {
  status: () => api.get<UpdateStatus>(ROOT),
  check: () => api.post<UpdateStatus>(`${ROOT}/check`),
  apply: (version: string) => api.post<UpdateStatus>(`${ROOT}/apply`, { version }),
  settings: (change: Partial<UpdateSettings>) => api.patch<UpdateSettings>(`${ROOT}/settings`, change),
};

/** Hours an admin can pick between checks; a saved value outside the list is shown too. */
export const CHECK_HOURS = [1, 2, 3, 4, 6, 8, 12, 24] as const;

/** The interval choices, "off" first. */
export function intervalOptions(current: UpdateSettings): { value: string; label: string }[] {
  const hours = [...new Set<number>([...CHECK_HOURS, current.check_every_hours])].toSorted((a, b) => a - b);
  return [
    { value: "off", label: "Off" },
    ...hours.map((h) => ({ value: String(h), label: h === 1 ? "Every hour" : `Every ${h} hours` })),
  ];
}

/** The change an interval choice makes. */
export function intervalChange(value: string): Partial<UpdateSettings> {
  return value === "off" ? { check: false } : { check: true, check_every_hours: Number(value) };
}

/** Whether an update runs: the page follows it. */
export const running = (run: UpdateRun | null | undefined): boolean => Boolean(run && run.outcome === null);

/** What an update is doing, in words. */
export function runLine(run: UpdateRun): string {
  switch (run.outcome) {
    case "done":
      return `Updated to ${run.to}.`;
    case "rolled_back":
      return `The update to ${run.to} was rolled back; ${run.from} runs again. ${sentence(run.detail)}`;
    case "failed":
      return `The update to ${run.to} failed. ${sentence(run.detail)}`;
    case null:
      break;
  }
  switch (run.phase) {
    case "checking":
      return "Checking for the latest release…";
    case "downloading":
      return run.progress === null ? `Downloading ${run.to}…` : `Downloading ${run.to}… ${run.progress}%`;
    case "verifying":
      return "Checking the download against SHA256SUMS…";
    case "unpacking":
      return `Unpacking ${run.to}…`;
    case "restarting":
      return "Restarting the server…";
    case "health_check":
      return `Waiting for ${run.to} to start…`;
    case "rolling_back":
      return `${run.to} did not start; going back to ${run.from}…`;
    case "finished":
      return `Finished ${run.to}.`;
  }
}

/** `text` as a sentence: a capital first letter and a full stop. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

/** The latest release's state in a word and a tone. */
export function latestLine(status: UpdateStatus): { label: string; tone: "ok" | "warn" | "neutral" } {
  if (!status.latest) return { label: status.check_error ? "Could not check" : "Not checked yet", tone: "neutral" };
  if (!status.available) return { label: "Up to date", tone: "ok" };
  if (status.installable) return { label: "Update available", tone: "warn" };
  return { label: "Needs the installer", tone: "neutral" };
}

/** `HH:MM` as the window's start, or null. */
export function validWindow(text: string): string | null {
  const match = /^(\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  return hours < 24 && minutes < 60 ? `${match[1]}:${match[2]}` : null;
}

/** A date and time in the reader's time zone, or `fallback`. */
export function formatWhen(value: string | null | undefined, fallback = "never"): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** The key that remembers a dismissed banner for one version. */
export const DISMISSED_KEY = "omz.update.dismissed";
