// Access reads and writes for the Share dialog: each write lands in the cache at once and rolls back if the server
// says no (the caller shows its hint). The page's lock in the tree flips with the page's restriction.

import { asConnectError, type ConnectError } from "../../host/connect";
import { mutate } from "../../data/cache";
import { paths } from "../../data/client";
import { useDocsQuery } from "../../data/hooks";
import { cache, docs } from "../../data/store";
import type * as T from "../../data/types";

export const usePageAccess = (id: string | null) => useDocsQuery<T.PageAccess>(id ? paths.pageAccess(id) : null, id ? () => docs().pageAccess(id) : undefined, { maxAgeMs: 5_000 });
export const useSpaceAccess = (key: string | null) => useDocsQuery<T.SpaceAccess>(key ? paths.spaceAccess(key) : null, key ? () => docs().spaceAccess(key) : undefined, { maxAgeMs: 5_000 });
export const useAccessRequests = (on: boolean) => useDocsQuery<T.ListOut<T.AccessRequest>>(on ? paths.accessRequests() : null, () => docs().accessRequests(), { maxAgeMs: 5_000 });

export const toIn = (g: Pick<T.Grant, "principal" | "level">): T.GrantIn => ({ principal: g.principal, level: g.level });

/** The row a picked principal becomes until the server answers with its own. */
export function grantOf(p: T.Principal, level: T.Level): T.Grant {
  const person = p.kind === "person" ? { id: p.id ?? "", email: p.sublabel || p.value || "", name: p.label, avatar_url: p.avatar_url ?? null } : null;
  return { principal: p.principal, kind: p.kind, value: p.value ?? null, label: p.label, level, person, agent: null, member_count: p.member_count ?? null };
}

/** `grants` with `g` added, or its level changed when it is already there (keys compare exactly, as received). */
export function withGrant(grants: T.Grant[], g: T.Grant): T.Grant[] {
  return grants.some((x) => x.principal === g.principal) ? grants.map((x) => (x.principal === g.principal ? { ...x, level: g.level } : x)) : [...grants, g];
}

export const withLevel = (grants: T.Grant[], principal: string, level: T.Level) => grants.map((g) => (g.principal === principal ? { ...g, level } : g));
export const without = (grants: T.Grant[], principal: string) => grants.filter((g) => g.principal !== principal);

function markRestricted(page: { id: string; space_key: string }, restricted: boolean) {
  cache.set<T.Page>(paths.page(page.id), (p) => (p ? { ...p, restricted } : p));
  cache.set<T.SpaceTree>(paths.tree(page.space_key), (t) => (t ? { ...t, nodes: t.nodes.map((n) => (n.id === page.id ? { ...n, restricted } : n)) } : t));
}

/** Access writes to one list go one after another, each with the version the previous one left (no self-stale). */
const chains = new Map<string, Promise<unknown>>();
// oxlint-disable-next-line eslint/no-shadow -- the inner name is the same thing, as in the Folio source
function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  chains.set(key, next);
  return next;
}

/** The version the person is looking at, sent back so a change made meanwhile by someone else isn't overwritten. */
const ifMatch = (key: string) => {
  const etag = cache.peek<{ etag?: string }>(key)?.etag;
  return etag ? { if_match: etag } : {};
};

/** After a refusal, read the truth again: a second change may have been riding on the rolled-back one. */
function refuse(key: string) {
  return (e: unknown): never => {
    cache.invalidate(key);
    throw asConnectError(e);
  };
}

export interface PageTarget {
  id: string;
  space_key: string;
}

/** Give the page its own list (`restricted`) with exactly `grants`, or drop it (inherit again). */
export function setPageAccess(page: PageTarget, next: { restricted: boolean; grants?: T.Grant[] }): Promise<T.PageAccess> {
  const key = paths.pageAccess(page.id);
  const guess = next.restricted ? next.grants : inheritedGuess(cache.peek<T.PageAccess>(key));
  return mutate(cache, {
    touches: [key, paths.page(page.id), paths.tree(page.space_key)],
    apply: (c) => {
      c.set<T.PageAccess>(key, (a) => (a ? { ...a, restricted: next.restricted, grants: guess ?? a.grants } : a));
      markRestricted(page, next.restricted);
    },
    run: () => inTurn(key, () => docs().setPageAccess(page.id, { ...(next.restricted ? { restricted: true, grants: (next.grants ?? []).map(toIn) } : { restricted: false }), ...ifMatch(key) })),
    settle: (c, answer) => {
      c.set(key, answer);
      markRestricted(page, answer.restricted);
    },
  }).catch(refuse(key));
}

/** What an unrestricted page will show before the server says: the space's list when we have it. */
function inheritedGuess(a: T.PageAccess | undefined): T.Grant[] | undefined {
  if (!a || a.inherits_from.kind !== "space") return undefined;
  return cache.peek<T.SpaceAccess>(paths.spaceAccess(a.inherits_from.space.key))?.grants;
}

export function setSpaceAccess(key: string, grants: T.Grant[]): Promise<T.SpaceAccess> {
  const k = paths.spaceAccess(key);
  return mutate(cache, {
    touches: [k],
    apply: (c) => c.set<T.SpaceAccess>(k, (a) => (a ? { ...a, grants } : a)),
    run: () => inTurn(k, () => docs().setSpaceAccess(key, grants.map(toIn), ifMatch(k))),
    settle: (c, answer) => c.set(k, answer),
  }).catch(refuse(k));
}

function dropRequest(id: string) {
  cache.set<T.ListOut<T.AccessRequest>>(paths.accessRequests(), (l) => (l ? { ...l, items: l.items.filter((r) => r.id !== id) } : l));
}

/** Say yes to a request at `level` (`pageOnly`: on this page alone): it leaves the list now and the lists it
 *  changed refresh once it landed. */
export function grantRequest(r: T.AccessRequest, level: T.Level, pageOnly = false): Promise<T.AccessRequest> {
  const ancestor = r.grant_scope?.kind === "ancestor" && r.grant_scope.page ? [paths.pageAccess(r.grant_scope.page.id)] : [];
  return mutate(cache, {
    touches: [paths.accessRequests()],
    apply: () => dropRequest(r.id),
    run: () => docs().grantRequest(r.id, level, pageOnly ? "page" : undefined),
    invalidate: [...(r.page ? [paths.pageAccess(r.page.id), paths.page(r.page.id)] : []), ...ancestor, paths.spaceAccess(r.space.key)],
  });
}

export function denyRequest(r: T.AccessRequest): Promise<T.AccessRequest> {
  return mutate(cache, { touches: [paths.accessRequests()], apply: () => dropRequest(r.id), run: () => docs().denyRequest(r.id) });
}

// ---------- refusals in people's words ----------

const KNOWN: Record<string, [string, string]> = {
  docs_acl_lockout: ["You'd lose your own access.", "Keep yourself as an admin or ask another admin."],
  docs_access_stale: ["Someone changed access while you had this open.", "Here's the current list. Make your change again if you still need it."],
  docs_acl_no_admin: ["A space needs at least one admin.", "Make someone else an admin first, then change this one."],
  docs_level_required: ["Only admins can change who has access.", "Ask an admin of this page to make the change."],
  docs_person_required: ["This needs a person's sign-in.", "An agent's key can't do this. Do it from your own account."],
  forbidden: ["Only admins can change who has access.", "Ask an admin of this page to make the change."],
  not_found: ["This isn't available to you anymore.", "It may have been deleted, or your access changed."],
  network: ["Can't reach Omega Star.", "Check your connection, then try again."],
  docs_unknown_principals: ["Someone on the list can no longer be added.", "They're no longer in the directory. Remove them, then try again."],
  docs_principal_form: ["Someone on the list can no longer be added.", "Pick them again from the list of people."],
  timeout: ["Omega Star took too long to answer.", "Try again in a moment."],
};

/** The keys a grant write named that the server can't take (422 docs_unknown_principals / docs_principal_form, the
 *  error's `principals`: set aside, gone, or an old email form), else none. */
export function refusedPrincipals(error: unknown): string[] {
  const e = asConnectError(error);
  if (e.code !== "docs_unknown_principals" && e.code !== "docs_principal_form") return [];
  const b = e.body as { principals?: unknown; error?: { principals?: unknown } } | null;
  const list = b?.error?.principals ?? b?.principals;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
}

/** "Ada Lovelace can no longer be added": the rows named go, the rest of the change is made again. */
export const cantAdd = (names: string): Refusal => ({ title: `${names} can no longer be added.`, hint: "They're no longer in the directory, so they were left out." });

export interface Refusal {
  title: string;
  hint: string;
}

/** A personal space is its owner's alone: the dialog says it, and a refused change (409) says it too. */
export const PERSONAL_ONLY: Refusal = { title: "Only you can see your personal space.", hint: "Move a page to a team space to share it." };

/** A personal space's key (`~ada`); team and archive keys are capitals. */
export const isPersonalKey = (key: string | null | undefined): boolean => !!key?.startsWith("~");

/** What went wrong and the way out: our words for the codes we know, else the server's message; its hint first. */
export function refusal(error: unknown): Refusal {
  const e: ConnectError = asConnectError(error);
  if (e.code === "docs_personal_space_private") return PERSONAL_ONLY;
  const known = Object.hasOwn(KNOWN, e.code) ? KNOWN[e.code] : undefined;
  const title = known?.[0] ?? (e.message || "That didn't save.");
  const hint = e.hint && e.hint !== title ? e.hint : (known?.[1] ?? "Try again. If it keeps happening, tell the Omega Star team.");
  return { title, hint };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
