// Who Docs works for (threads/docs-app-storage.md): the person the shell names (shell/docsHost.ts), watched here so
// the first load carries none of it. A person becoming known keeps what Docs holds; another person signing in, or a
// sign-out, makes Docs let go of what it holds for the last one (memory only: their disk copies stay theirs).

import { useSyncExternalStore } from "react";
import { docsWho } from "../host/docsHost";

let last: string | null = null;
let wasIn: boolean | null = null;
let watching: (() => void) | null = null;
const replaced = new Set<() => void>();
const seen = new Set<() => void>();

/** Compare who is signed in now with the last person Docs knew of; `signedOut` forces a sign-out. */
export function checkDocsOwner(signedOut = false) {
  const id = signedOut ? null : docsWho().person();
  if (!signedOut && (!id || id === last)) return;
  if (signedOut && last === null) return;
  const had = last;
  last = id;
  seen.forEach((f) => f());
  if (had !== null) replaced.forEach((f) => f());
}

function check() {
  const now = docsWho().signedIn();
  const out = wasIn === true && now === false;
  if (now !== null) wasIn = now;
  checkDocsOwner(out);
}

/** Keys the shell kept for whoever used the computer before they were per person (docs.last.v1): removed here, in
 *  Docs' lazy code, so the first load carries no cleanup. */
const SHARED = ["omz.docs.last.v1"];

function sweepShared() {
  try {
    SHARED.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Storage off: nothing kept either.
  }
}

/** Start watching the shell's answer (once, when Docs first loads; tests call it again after resetDocsOwner). */
export function watchDocsOwner() {
  if (watching) return;
  sweepShared();
  wasIn = docsWho().signedIn();
  watching = docsWho().watch(check);
  checkDocsOwner();
}

/** Another person signed in, or the computer signed out: drop caches, live docs and offers of the last person. */
export function onDocsPersonReplaced(fn: () => void): () => void {
  replaced.add(fn);
  return () => void replaced.delete(fn);
}

/** Let go now of everything held for the person in memory (before a sign-out removes their copies). */
export const letGoOfPerson = () => replaced.forEach((f) => f());

/** The person Docs knows of (for re-reading per-person caches once known), and a subscription to it. */
export const docsOwnerSeen = (): string | null => last;
export function onDocsOwnerSeen(fn: () => void): () => void {
  seen.add(fn);
  return () => void seen.delete(fn);
}

/** The person Docs works for, as React reads it (the editor keeps what it paints per person: DocStatic `person`). */
export const useDocsPerson = (): string | undefined => useSyncExternalStore(onDocsOwnerSeen, docsOwnerSeen) ?? undefined;

/** Tests: nobody known, not watching. */
export function resetDocsOwner() {
  watching?.();
  watching = null;
  last = null;
  wasIn = null;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
