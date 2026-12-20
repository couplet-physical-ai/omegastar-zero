// The call a person is in lives here, outside the Meetings page, so other pages keep it going.
// The shell holds the call's one frame (call.tsx).
// The session ends the call when the person signs out, another person signs in, or the signed-in view goes away.
// Only a type is imported, so the session loads no meeting code to end it.
import type { JoinLink } from "./state";

export interface Call {
  /** Whose call it is: another person signing in on this app never sees it. */
  owner: string;
  slug: string;
  title: string;
  link: JoinLink;
}

export interface CallState {
  call: Call | null;
  /** The Meetings page's stage the frame covers, while the page shows the call; null elsewhere. */
  stage: HTMLElement | null;
  /** Counts the presses of Back to call, so a Meetings page already open turns to the call. */
  asked: number;
}

let state: CallState = { call: null, stage: null, asked: 0 };
const listeners = new Set<() => void>();

function update(next: Partial<CallState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

/** For `useSyncExternalStore`. */
export function subscribeCall(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const callState = (): CallState => state;

/** Starts `call` in the app's frame; a call already running ends, since one frame holds one call. */
export function joinCall(call: Call): void {
  update({ call });
}

/** Ends the call: its frame goes, and Jitsi drops the person from the room. */
export function leaveCall(): void {
  if (state.call) update({ call: null });
}

/** Ends the call if it is `owner`'s. */
export function endCallOf(owner: string): void {
  if (state.call?.owner === owner) leaveCall();
}

let leaving: { owner: string; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * Ends `owner`'s call once the session's view is gone, as when the app goes back to sign-in. A view that mounts again
 * at once for the same person, as React's strict mode does, keeps it through [`keepCall`].
 */
export function endCallSoon(owner: string): void {
  if (leaving !== null) clearTimeout(leaving.timer);
  leaving = {
    owner,
    timer: setTimeout(() => {
      leaving = null;
      endCallOf(owner);
    }, 0),
  };
}

/** Keeps `owner`'s call when their session view mounts again before [`endCallSoon`] ran. */
export function keepCall(owner: string): void {
  if (leaving?.owner !== owner) return;
  clearTimeout(leaving.timer);
  leaving = null;
}

/** Names the call by its room's title once the room list has it. */
export function nameCall(slug: string, title: string): void {
  if (state.call?.slug === slug && state.call.title !== title) update({ call: { ...state.call, title } });
}

/** Asks an open Meetings page to show the call again. */
export function askForCall(): void {
  update({ asked: state.asked + 1 });
}

/** The ref of the page's stage: the frame covers it while it is on the page. */
export function holdStage(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined;
  update({ stage: element });
  return () => {
    if (state.stage === element) update({ stage: null });
  };
}
