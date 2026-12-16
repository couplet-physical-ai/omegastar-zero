// What the app shell hands the lazy Docs chunks: who is signed in. A leaf module, so importing it from Docs pulls
// no shell code into a Docs chunk. The shell calls `setDocsWho` (or `bindDocsPerson`) once it knows the person.

/** Who is signed in, as Docs sees it; Docs (data/person.ts) watches it. */
export interface DocsWho {
  /** The person's id, or null before sign-in, while unknown, and in tests. */
  person(): string | null;
  /** Signed in (true), out (false), or not known yet (null). */
  signedIn(): boolean | null;
  /** Calls `fn` when either may have changed. */
  watch(fn: () => void): () => void;
}

let who: DocsWho = { person: () => null, signedIn: () => null, watch: () => () => {} };

export const docsWho = (): DocsWho => who;
export const setDocsWho = (w: DocsWho) => void (who = w);

/** The signed-in person's id (Docs keeps one disk cache per person), or null before sign-in and in tests. */
export const docsOwner = (): string | null => who.person();

/** Tests: the person is `f()`. */
export const setDocsOwner = (f: () => string | null) => void (who = { ...who, person: f });

const listeners = new Set<() => void>();
let bound: { person: string | null; signedIn: boolean | null } = { person: null, signedIn: null };

/** The shell's session, told to Docs: the person's id when signed in, null when signed out, undefined while unknown. */
export function bindDocsPerson(person: string | null | undefined) {
  bound = { person: person ?? null, signedIn: person === undefined ? null : person !== null };
  if (who.watch !== watchBound) who = { person: () => bound.person, signedIn: () => bound.signedIn, watch: watchBound };
  listeners.forEach((f) => f());
}

function watchBound(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Who the person is: the server's answer, or, only while offline in an app that keeps an account, the one this
 *  computer stays signed in with. A browser that keeps no account never falls back. */
export function personOf(server: string | null | undefined, s: { signedIn: boolean; online: boolean; account: { personId: string | null } | null }, keepsAccount: boolean): string | null {
  return server ?? (keepsAccount && s.signedIn && !s.online ? (s.account?.personId ?? null) : null);
}

/** `base` + this person's id, or null while nobody is known (nothing is read or kept then). */
export function personKey(base: string): string | null {
  const id = who.person();
  return id ? base + encodeURIComponent(id) : null;
}
