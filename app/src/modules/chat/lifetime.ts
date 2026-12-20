// The chat session outlives the Chat page (see store.ts). The shell ends it when the person signs out or another
// person signs in. This file imports nothing, so the shell does not load chat code to end it.

let current: { owner: string; end: () => Promise<void> } | null = null;

/** Records how to end `owner`'s chat session; the chat store calls this when it starts one. */
export function chatSessionStarted(owner: string, end: () => Promise<void>): void {
  current = { owner, end };
}

/** Forgets the record once the store ended the session itself. */
export function chatSessionEnded(end: () => Promise<void>): void {
  if (current?.end === end) current = null;
}

/** Ends `owner`'s chat session now: polling stops and its event queue is deleted. Settles once the queue is gone. */
export function endChatSession(owner: string): Promise<void> {
  const session = current;
  if (session?.owner !== owner) return Promise.resolve();
  current = null;
  return session.end();
}

let leaving: { owner: string; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * Ends `owner`'s chat session once the session's view is gone: the app went back to sign-in. A view that mounts again
 * at once for the same person (React's strict mode remounts) keeps it, through [`keepChatSession`].
 */
export function endChatSessionSoon(owner: string): void {
  if (leaving !== null) clearTimeout(leaving.timer);
  leaving = {
    owner,
    timer: setTimeout(() => {
      leaving = null;
      void endChatSession(owner);
    }, 0),
  };
}

/** Keeps `owner`'s chat session when their session view mounts again before [`endChatSessionSoon`] ran. */
export function keepChatSession(owner: string): void {
  if (leaving?.owner !== owner) return;
  clearTimeout(leaving.timer);
  leaving = null;
}
