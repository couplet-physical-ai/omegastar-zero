// One inbox store and, in the iPhone app, one push runtime for the signed-in session.

import { useEffect, useSyncExternalStore } from "react";

import { isIos, native } from "../mobile/native";
import { decideRequest, sendChat } from "./actions";
import { notifyApi } from "./api";
import { PushRuntime, type PushStatus } from "./push";
import { NotifyStore } from "./store";

let navigateTo: (path: string) => void = () => undefined;
let store: NotifyStore | null = null;
let push: PushRuntime | null = null;

export function notifyStore(): NotifyStore {
  store ??= new NotifyStore(notifyApi, (count) => push?.setBadge(count));
  return store;
}

/** The push runtime in the iPhone app; null on the web and the desktop. */
export function pushRuntime(): PushRuntime | null {
  if (!isIos()) return null;
  push ??= new PushRuntime({
    bridge: native,
    client: notifyApi,
    actions: {
      markRead: (ids) => notifyStore().markRead(ids),
      sendChat,
      decide: decideRequest,
      navigate: (path) => navigateTo(path),
    },
    refresh: () => void notifyStore().refresh(),
  });
  return push;
}

/** Runs the inbox, and on the iPhone push, while the server has the notify module on. */
export function useNotifyRuntime(enabled: boolean, navigate: (path: string) => void): NotifyStore {
  useEffect(() => {
    navigateTo = navigate;
  }, [navigate]);
  useEffect(() => {
    if (!enabled) return undefined;
    const inbox = notifyStore();
    const phone = pushRuntime();
    inbox.start();
    void phone?.start();
    // The event stream misses what arrives while the app sleeps in the background: catch up when it is shown again.
    const shown = () => {
      if (document.visibilityState === "visible") void inbox.refresh();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      inbox.stop();
      phone?.stop();
    };
  }, [enabled]);
  return notifyStore();
}

const NO_PUSH: PushStatus = { state: null, device: null, error: null };
const noSubscribe = () => () => undefined;

/** This device's push permission and registration; all empty off the iPhone. */
export function usePushStatus(): PushStatus {
  const phone = pushRuntime();
  return useSyncExternalStore(phone?.subscribe ?? noSubscribe, phone?.getStatus ?? (() => NO_PUSH));
}

/** Runs before the session ends: the server forgets this device, the badge clears. */
export async function signOutNotifications(): Promise<void> {
  await push?.signOut();
  store?.stop();
}
