import type { Health, Profile } from "../host";

/** Whether `url` reaches the server by an IP address (with the pinned certificate) rather than a name. */
export function isAddressUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
  } catch {
    return false;
  }
}

/** The domain URL a profile paired by IP should move to once the server's domain is active, or null. */
export function switchTarget(profileUrl: string | null | undefined, domain: string | null | undefined, active: boolean): string | null {
  if (!profileUrl || !domain || !active || !isAddressUrl(profileUrl)) return null;
  return `https://${domain}`;
}

/** The active domain a `/healthz` answer names, for people who cannot read the admin domain settings. */
export function healthDomain(health: unknown): string | null {
  const domain = (health as { domain?: unknown } | null)?.domain;
  return typeof domain === "string" && domain ? domain : null;
}

export interface SwitchDeps {
  probe: (url: string, fingerprint: string) => Promise<Health>;
  save: (profile: Profile) => Promise<void>;
}

/** Moves the saved profile to `target` (contract/profile.md): checked first against the public CA,
 *  then saved with no pinned fingerprint. The session stays, since it belongs to the server rather than the address. */
export async function switchProfile(profile: Profile, target: string, deps: SwitchDeps): Promise<Profile> {
  await deps.probe(target, "");
  const next: Profile = { ...profile, url: target, fingerprint: null };
  await deps.save(next);
  return next;
}
