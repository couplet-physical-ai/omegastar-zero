// A file's room the server answers for but does not let in.
// Its socket closes before it opens, while the file's own read succeeds.
//
// A browser hides why an upgrade was refused: the server's 403 `drive_bad_origin` looks like a dropped network.
// A plain GET of the room's address cannot say either.
// A browser sends no Origin on a same-origin GET, so the server refuses that GET at every address.
//
// The page can see the server's public URL.
// Once its domain has a certificate, its answers name it in `x-omz-public-url`.
// A page at another address is refused on every try: the frame says where to open the server, and the room stops.
import { useCallback, useSyncExternalStore } from "react";

import { activeTransport } from "../../../../api/client";
import { webTransport } from "../../../../api/transport";

export interface Refusal {
  /** Where the server takes this file's room from, when this page is somewhere else; null when that is not known. */
  at: string | null;
  /** Sockets refused in a row. */
  times: number;
}

/** Sockets refused in a row before the frame says so, when the server named no other address. */
export const REFUSALS_SAID = 3;

const refusals = new Map<string, Refusal>();
const listeners = new Set<() => void>();

function tell(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What is known of the refusals of `itemId`'s room, null while its sockets open. */
export function refusalOf(itemId: string): Refusal | null {
  return refusals.get(itemId) ?? null;
}

/** Hears every refused socket and every cleared refusal. */
export const onRefusal = subscribe;

/** One more socket of `itemId`'s room was refused; `at` is the server's address when this page is elsewhere. */
export function noteRefused(itemId: string, at: string | null): Refusal {
  const next = { at, times: (refusals.get(itemId)?.times ?? 0) + 1 };
  refusals.set(itemId, next);
  tell();
  return next;
}

/** The room's socket opened, or its frame went. */
export function clearRefusal(itemId: string): void {
  if (!refusals.delete(itemId)) return;
  tell();
}

/** Whether the frame says the room is refused: at once for another address, after a few tries otherwise. */
export const refusalShown = (refusal: Refusal | null): refusal is Refusal => refusal !== null && (refusal.at !== null || refusal.times >= REFUSALS_SAID);

/** The refusal the frame shows for `itemId`, following every change. */
export function useRefusal(itemId: string): Refusal | null {
  const read = useCallback(() => {
    const refusal = refusalOf(itemId);
    return refusalShown(refusal) ? refusal : null;
  }, [itemId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** The header the server names its public URL in (contract/server-api.md). */
const PUBLIC_URL_HEADER = "x-omz-public-url";

/** How long the page waits for the server to name its address. */
const ADDRESS_WAIT_MS = 5_000;

/** The server's public URL as its answers name it, read from a same-origin answer; null when it names none. */
async function namedAddress(): Promise<string | null> {
  try {
    const answer = await fetch("/healthz", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(ADDRESS_WAIT_MS) });
    return answer.headers.get(PUBLIC_URL_HEADER);
  } catch {
    return null;
  }
}

let reader: (() => Promise<string | null>) | null = null;

/** Tests and the local harness say what the server names as its address here (null: ask the page's own server). */
export function setAddressReader(read: (() => Promise<string | null>) | null): void {
  reader = read;
}

/**
 * The server's public URL as its answers name it, when this page is not at it; otherwise null.
 * Only a page that reaches its server with cookies is held to its address: the apps sign their sockets.
 */
export async function otherAddress(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  let named: string | null = null;
  if (reader) named = await reader();
  else if (activeTransport() === webTransport) named = await namedAddress();
  if (!named) return null;
  try {
    const url = new URL(named);
    return url.origin === window.location.origin ? null : url.origin;
  } catch {
    return null;
  }
}
