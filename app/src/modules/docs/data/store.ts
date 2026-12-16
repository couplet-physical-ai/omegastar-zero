// The one Docs data context per window: the transport, the typed API on it, the read cache and the event stream.
// Tests swap the transport for the in-memory fake (./fake.ts) with setDocsTransport.

import { DocsCache } from "./cache";
import { docsApi, type DocsApi } from "./client";
import { DocsEvents } from "./events";
import { liveTransport, type DocsTransport } from "./transport";
import { setKvOwner } from "./kv";
import { docsOwner } from "../host/docsHost";
import { onDocsPersonReplaced, watchDocsOwner } from "./person";

let transport: DocsTransport | null = null;
let api: DocsApi | null = null;
export const cache = new DocsCache();
export const events = new DocsEvents(cache, () => docsTransport().stream);
// Another person signed in, or the computer signed out: nothing read for the last one stays in memory.
onDocsPersonReplaced(() => cache.clear());
watchDocsOwner();
// Copies an earlier sign-out couldn't delete (another tab held them open) go now; off the page's paint path.
const wipesLeft = () => {
  try {
    return Object.keys(localStorage).some((k) => k.startsWith("omega-docs-wipe:"));
  } catch {
    return false;
  }
};
if (wipesLeft()) void import("./signOut").then((m) => m.finishWipes(docsOwner()));

export function docsTransport(): DocsTransport {
  return (transport ??= liveTransport());
}

export function docs(): DocsApi {
  return (api ??= docsApi(docsTransport(), { unsure: (path) => void setTimeout(rereadAfter, 0, path) }));
}

/** After a write that may have landed (503 db_busy): what the page shows is read again, after the write's own
 *  rollback, so the person sees what was saved before trying again. A page route re-reads that page (and the
 *  sidebar tree); anything else re-reads every page view on screen. Only watched keys fetch. */
function rereadAfter(path: string) {
  const page = /^\/pages\/([0-9a-fA-F-]{36})(?:[/?]|$)/.exec(path)?.[1];
  if (page) cache.invalidate(new RegExp(`^/pages/${page}(?:[/?]|$)`), /^\/spaces\/[^/]+\/tree$/);
  else cache.invalidate(/^\/pages\//);
}

/** Tests and harnesses: use this transport from now on (and start from an empty cache). */
export function setDocsTransport(t: DocsTransport | null) {
  transport = t;
  api = null;
  cache.clear();
}

/** Disk copies are per person: the signed-in person's id (from the platform's /me), or nobody yet. */
export function syncOwner(): string | null {
  const id = docsOwner();
  if (id) setKvOwner(id);
  return id;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
