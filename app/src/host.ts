import { invoke } from "@tauri-apps/api/core";

import { useTransport } from "./api/client";
import { inTauri, tauriTransport } from "./api/tauri";

/** The active server profile as the desktop app stores it (see contract/profile.md). */
export interface Profile {
  url: string;
  fingerprint: string | null;
  api_key: string | null;
  setup_token: string | null;
  session: string | null;
}

export interface Health {
  ok: boolean;
  version: string;
  /** `starting` once set up while a bundled service does not answer yet, e.g. after a reboot. */
  mode: "setup" | "starting" | "ready";
  services?: Record<string, "up" | "starting">;
  /** The server has the Google-only lock on and answers only those signed in; `version` is empty then. */
  locked?: boolean;
}

let baseUrl = "";

/** Desktop-only operations, all carried out by the Rust side of the app. */
export const desktop = {
  isDesktop: inTauri,
  /** The current profile, or null when the file is missing or names none. */
  async loadProfile(): Promise<Profile | null> {
    const profile = await invoke<Profile | null>("omz_profile_load");
    if (profile) baseUrl = profile.url;
    return profile;
  },
  /** Writes `profile` as the current one and sends every later request to it. */
  async saveProfile(profile: Profile): Promise<void> {
    await invoke("omz_profile_save", { profile });
    baseUrl = profile.url;
  },
  /** Checks that `url` answers `/healthz` over TLS pinned to `fingerprint`. */
  async probe(url: string, fingerprint: string): Promise<Health> {
    try {
      return await invoke<Health>("omz_probe", { url, fingerprint });
    } catch (failure) {
      throw probeFailure(failure, fingerprint);
    }
  },
};

/**
 * The Rust side answers with the TLS library's text ("invalid peer certificate: ApplicationVerificationFailure").
 * People see plain words instead; the original stays as the cause.
 */
export function probeFailure(failure: unknown, fingerprint: string): Error {
  const text = failure instanceof Error ? failure.message : String(failure);
  let message: string | null = null;
  if (/invalid peer certificate|certificate/i.test(text)) {
    message = fingerprint
      ? "This server's certificate does not match the fingerprint. Check the fingerprint with your admin."
      : "This device does not trust this server's certificate. Ask your admin for its certificate fingerprint.";
  } else if (/connect|dns|resolve|timed out|refused|unreachable/i.test(text)) {
    message = "The server did not answer. Check the address and that the server is running.";
  }
  return message === null ? (failure instanceof Error ? failure : new Error(text)) : new Error(message, { cause: failure });
}

/** Routes the API client through the pinned Rust transport when running as the desktop app. */
export function installTransport(): void {
  if (inTauri()) useTransport(tauriTransport(() => baseUrl));
}
