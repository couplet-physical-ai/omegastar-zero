// Google-only sign-in: the lock's API and the checks the settings page runs before it calls it.
// The server stays the source of truth: it refuses the lock without Google (`google_unavailable`)
// and without a test sign-in from an allowed address (`google_lock_untested`).
import { api } from "../api/client";
import { isDomainName, normalizeDomain } from "../api/server";
import type { FormRules } from "../ui";

export interface GoogleLock {
  enabled: boolean;
  domains: string[];
  google_configured: boolean;
  has_domain: boolean;
  tested_email: string | null;
  tested_at: string | null;
}

const LOCK_PATH = "/api/v1/access/google-lock";

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export function asGoogleLock(data: unknown): GoogleLock {
  const raw = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  return {
    enabled: raw.enabled === true,
    domains: Array.isArray(raw.domains) ? raw.domains.filter((entry): entry is string => typeof entry === "string") : [],
    google_configured: raw.google_configured === true,
    has_domain: raw.has_domain !== false,
    tested_email: text(raw.tested_email),
    tested_at: text(raw.tested_at),
  };
}

export const loadGoogleLock = async (): Promise<GoogleLock> => asGoogleLock(await api.get<unknown>(LOCK_PATH));

export const setGoogleLock = async (enabled: boolean, domains: string[]): Promise<GoogleLock> => asGoogleLock(await api.put<unknown>(LOCK_PATH, { enabled, domains }));

/** The domains typed in the field: split on commas, spaces and lines, cleaned, without repeats. */
export function parseDomains(input: string): string[] {
  const found = input
    .split(/[\s,;]+/)
    .map((entry) => normalizeDomain(entry.replace(/^@/, "")))
    .filter(Boolean);
  return [...new Set(found)];
}

/** Where the browser goes to sign in with Google and come back with the result. */
export const lockTestPath = (domains: string[]): string => `${LOCK_PATH}/test?domains=${domains.map(encodeURIComponent).join(",")}`;

/** Whether `email` belongs to one of `domains`. */
export function emailAllowed(email: string | null, domains: string[]): boolean {
  const at = email?.lastIndexOf("@") ?? -1;
  if (!email || at < 0) return false;
  return domains.includes(email.slice(at + 1).toLowerCase());
}

/** Why the switch cannot be turned on yet, or null when it can. */
export function lockBlocker(lock: GoogleLock, domains: string[]): string | null {
  if (!lock.google_configured) return "Set up Google sign-in above first.";
  if (!lock.has_domain) return "Give the server a domain first. The lock needs one.";
  if (!domains.length) return "Add the email domains people sign in with first.";
  if (!emailAllowed(lock.tested_email, domains)) return "Test Google sign-in with an address in these domains first.";
  return null;
}

export interface LockValues {
  domains: string;
}

export const lockRules: FormRules<LockValues> = {
  domains: {
    label: "Allowed email domains",
    required: true,
    requiredMessage: "Enter at least one domain, such as example.com.",
    check: (value) => {
      const wrong = parseDomains(String(value)).find((domain) => !isDomainName(domain));
      return wrong ? `${wrong} is not a domain. Enter names such as example.com.` : null;
    },
  },
};

export const lockServerFields = { domains: "domains" } as const;
export const lockServerCodes = {} as const;
