// A live room's state, followed by the component that shows it. A keystroke moves the room's save state twice
// (Saving, then Saved): only the components that show it render for that, never the page around them.

import { useCallback, useSyncExternalStore } from "react";
import type { LiveState } from "./provider";
import type { LiveDoc } from "./rooms";

/** The room's state as it is now; null without a room. */
export function useRoomState(live: LiveDoc | null): LiveState | null {
  const subscribe = useCallback((changed: () => void) => (live ? live.onChange(changed) : () => undefined), [live]);
  return useSyncExternalStore(subscribe, () => live?.provider.current ?? null);
}
