import { z } from "zod";

import { type Actor, type AppState, logger, type Membership, serde } from "../../core/index.ts";

// `warn!` in `omz_platform::audience`: tracing's target is the module path.
const log = logger("omz_platform::audience");

/** Who something reaches: everyone signed in, listed people (emails), realm roles or groups. */
export interface Audience {
  everyone: boolean;
  /** Emails, compared ignoring case. An API key matches as its owner. */
  people: string[];
  /** Realm roles or API key scopes, compared ignoring case. */
  roles: string[];
  /**
   * Group names or full paths such as `/teams/platform`, compared ignoring case.
   * An API key matches as its owner.
   */
  groups: string[];
}

/** The Rust type for core's serde layer: every field `#[serde(default)]`, unknown keys ignored, `null` refused. */
export const AudienceSchema: z.ZodType<Audience> = serde(
  z.object({
    everyone: z.boolean().default(false),
    people: z.array(z.string()).default(() => []),
    roles: z.array(z.string()).default(() => []),
    groups: z.array(z.string()).default(() => []),
  }),
  { name: "Audience" },
);

/** `Audience::default()`: reaches nobody. */
export function defaultAudience(): Audience {
  return { everyone: false, people: [], roles: [], groups: [] };
}

/** serde output of an [`Audience`], keys in declaration order. */
export function serializeAudience(audience: Audience): Audience {
  return {
    everyone: audience.everyone,
    people: [...audience.people],
    roles: [...audience.roles],
    groups: [...audience.groups],
  };
}

/** What audiences compare a signed-in caller against. */
export interface Viewer {
  email: string | null;
  roles: string[];
  groups: string[];
}

/** `str::eq_ignore_ascii_case`: only ASCII letters fold. */
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return asciiLowercase(a) === asciiLowercase(b);
}

function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** `str::trim_start_matches('/')`. */
function trimLeadingSlashes(text: string): string {
  let start = 0;
  while (text[start] === "/") start += 1;
  return text.slice(start);
}

/**
 * Whether `name` is in `list`, ignoring surrounding whitespace and ASCII case. JS `trim` strips U+FEFF and keeps
 * U+0085, which Rust's `str::trim` does the other way round.
 */
export function listed(list: readonly string[], name: string): boolean {
  const wanted = name.trim();
  return list.some((item) => eqIgnoreAsciiCase(item.trim(), wanted));
}

/** Whether `path`, such as `/teams/platform`, is named by `entry` as a path or by its last part. */
export function namesGroup(entry: string, path: string): boolean {
  const trimmedEntry = trimLeadingSlashes(entry.trim());
  const trimmedPath = trimLeadingSlashes(path);
  const name = trimmedPath.slice(trimmedPath.lastIndexOf("/") + 1);
  return eqIgnoreAsciiCase(trimmedEntry, trimmedPath) || eqIgnoreAsciiCase(trimmedEntry, name);
}

/**
 * `Viewer::of`: the caller as `audiences` see it, or `null` for anonymous and setup callers.
 * The email of an API key's owner and anyone's groups are looked up only when an audience
 * names people or groups that the request alone cannot answer.
 */
export async function viewerOf(
  state: AppState,
  actor: Actor,
  audiences: Iterable<Audience>,
): Promise<Viewer | null> {
  let email: string | null;
  let roles: string[];
  const data = actor.data;
  switch (data.kind) {
    case "user":
      email = data.email;
      roles = [...data.roles];
      break;
    case "api_key":
      email = null;
      roles = [...data.scopes];
      break;
    default:
      return null;
  }
  const person = actor.person();
  if (person === undefined) return null;
  let needed = false;
  for (const a of audiences) {
    if (!a.everyone && (a.groups.length > 0 || (email === null && a.people.length > 0))) {
      needed = true;
      break;
    }
  }
  let found: Membership = { email: "", groups: [] };
  if (needed) {
    try {
      found = await state.membership(person);
    } catch (error) {
      log.warn("audience membership lookup failed", { person, error });
      found = { email: "", groups: [] };
    }
  }
  return {
    email: email ?? (found.email === "" ? null : found.email),
    roles,
    groups: found.groups,
  };
}

/** `Audience::reaches`: whether the audience reaches `viewer`. Admins get no special case here. */
export function audienceReaches(audience: Audience, viewer: Viewer | null | undefined): boolean {
  if (viewer === null || viewer === undefined) return false;
  return (
    audience.everyone ||
    (viewer.email !== null && listed(audience.people, viewer.email)) ||
    viewer.roles.some((role) => listed(audience.roles, role)) ||
    viewer.groups.some((path) => audience.groups.some((entry) => namesGroup(entry, path)))
  );
}
