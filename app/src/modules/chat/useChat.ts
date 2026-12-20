import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";

import { type ChatApi, chatSession } from "./store";

export type { ChatApi, SendTarget } from "./store";

export const ChatContext = createContext<ChatApi | null>(null);

export function useChatApi(): ChatApi {
  const value = useContext(ChatContext);
  if (!value) throw new Error("useChatApi outside ChatContext");
  return value;
}

/** `owner`'s chat session (store.ts), attached while the calling page is open. */
export function useChatStore(owner: string): ChatApi {
  const session = chatSession(owner);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => session.attach(), [session]);
  return useMemo<ChatApi>(() => ({ ...session.actions, ...snapshot }), [session, snapshot]);
}
