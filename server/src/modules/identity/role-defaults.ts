//! Which modules have had their `member` and `guest` defaults.
//!
//! A module's defaults are given once, at its first install on this server.
//! A restart, an update and a catalog follow give none, so a grant an admin took away stays away.
//! On the first v0.3.0 start every module already in Keycloak (its `<id>:read` role exists) counts as given:
//! it keeps the grants v0.2.5 listed.
//! A module removed with its roles leaves the list, and a new install gives its defaults again.

import { type Executor, settings } from "../../core/index.ts";
import type { Keycloak } from "./kc.ts";

const SETTING = "access.role_defaults_given";

function ids(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined;
}

/// The modules that had their defaults. On the first v0.3.0 start: every module Keycloak already has roles for.
export async function defaultsGiven(pool: Executor, kc: Keycloak): Promise<string[]> {
  const stored = ids(await settings.get<unknown>(pool, SETTING, (raw) => raw));
  if (stored !== undefined) return stored;
  const url = kc.url(["roles"]);
  url.searchParams.append("briefRepresentation", "true");
  url.searchParams.append("max", "10000");
  const reps = await kc.getJson<unknown>(url, "role");
  const there = new Set<string>();
  for (const rep of Array.isArray(reps) ? reps : []) {
    const name: unknown = typeof rep === "object" && rep !== null ? (rep as Record<string, unknown>)["name"] : undefined;
    if (typeof name === "string" && name.endsWith(":read")) there.add(name.slice(0, -":read".length));
  }
  const seeded = [...there].toSorted();
  await settings.set(pool, SETTING, seeded);
  return seeded;
}

/// Adds `added` to the modules that had their defaults.
export async function recordDefaults(pool: Executor, given: readonly string[], added: readonly string[]): Promise<void> {
  const all = [...new Set([...given, ...added])].toSorted();
  if (all.length !== given.length) await settings.set(pool, SETTING, all);
}

/// Takes `id` off the list, once its roles are gone with every grant of them.
export async function forgetDefaults(pool: Executor, id: string): Promise<void> {
  const stored = ids(await settings.get<unknown>(pool, SETTING, (raw) => raw));
  if (stored?.includes(id) === true) await settings.set(pool, SETTING, stored.filter((given) => given !== id));
}
