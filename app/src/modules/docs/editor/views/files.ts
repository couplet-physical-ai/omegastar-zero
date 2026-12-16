// File and image URLs through the host: `fileUrl` is synchronous, and `subscribeFiles` (optional) says when to
// ask again (a proxy signature arrived). Views re-read on that signal: no re-mount, no document change.
import { useCallback, useSyncExternalStore } from "react";
import type { DocServices, FileRef } from "../types";

type Files = Pick<Partial<DocServices>, "fileUrl" | "subscribeFiles">;
const never = () => () => {};

/** Re-reads `read()` whenever the host reports new file URLs. */
export function useFiles<T>(services: Files, read: () => T): T {
  const has = !!services.subscribeFiles;
  const subscribe = useCallback((fn: () => void) => services.subscribeFiles?.(fn) ?? (() => {}), [services]);
  return useSyncExternalStore(has ? subscribe : never, read, read);
}

export function useFileUrl(services: Files, ref: FileRef, opts?: { download?: boolean }): string | null {
  return useFiles(services, () => services.fileUrl?.(ref, opts) ?? null);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
