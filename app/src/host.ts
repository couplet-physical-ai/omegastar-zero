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
  probe(url: string, fingerprint: string): Promise<Health> {
    return invoke<Health>("omz_probe", { url, fingerprint });
  },
};

/** Routes the API client through the pinned Rust transport when running as the desktop app. */
export function installTransport(): void {
  if (inTauri()) useTransport(tauriTransport(() => baseUrl));
}
