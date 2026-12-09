import type { View } from "./narrow";

export interface Route {
  view: View | null;
  thread: { streamId: number; topic: string } | null;
}

const BASE = "/chat";

function decode(s: string | undefined): string {
  try {
    return decodeURIComponent(s ?? "");
  } catch {
    return s ?? "";
  }
}

/** The app path for a view plus an open thread. */
export function routeToPath(route: Route): string {
  const v = route.view;
  let path = BASE;
  if (v?.kind === "channel" || v?.kind === "topic") path += `/channel/${v.streamId}`;
  else if (v?.kind === "dm") path += `/dm/${[...v.userIds].toSorted((a, b) => a - b).join(",")}`;
  else if (v?.kind === "search") path += `/search/${encodeURIComponent(v.query)}`;
  if (route.thread && (v?.kind === "channel" || v?.kind === "topic")) path += `/topic/${encodeURIComponent(route.thread.topic)}`;
  return path;
}

/** Reads a route back from an app path; unknown paths give an empty route. */
export function pathToRoute(path: string): Route {
  const parts = path.replace(/^\/chat\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "channel") {
    const streamId = Number.parseInt(parts[1] ?? "", 10);
    if (!Number.isFinite(streamId)) return { view: null, thread: null };
    const thread = parts[2] === "topic" && parts[3] !== undefined ? { streamId, topic: decode(parts[3]) } : null;
    return { view: { kind: "channel", streamId }, thread };
  }
  if (parts[0] === "dm") {
    const ids = (parts[1] ?? "")
      .split(",")
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
    return { view: ids.length ? { kind: "dm", userIds: ids.toSorted((a, b) => a - b) } : null, thread: null };
  }
  if (parts[0] === "search" && parts[1]) return { view: { kind: "search", query: decode(parts[1]) }, thread: null };
  return { view: null, thread: null };
}
