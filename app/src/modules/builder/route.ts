import { useSyncExternalStore } from "react";

export type BuilderRoute =
  | { tab: "apis" }
  | { tab: "apis"; api: string }
  | { tab: "apis"; api: string; records: string }
  | { tab: "layout" }
  | { tab: "plugins" };

export const BASE = "/builder";

/** The builder screen for an app path under `/builder`. */
export function parseRoute(path: string): BuilderRoute {
  const parts = path
    .slice(BASE.length)
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  const [tab, api, sub, collection] = parts;
  if (tab === "layout") return { tab: "layout" };
  if (tab === "plugins") return { tab: "plugins" };
  if (tab === "apis" && api) {
    if (sub === "records" && collection) return { tab: "apis", api, records: collection };
    return { tab: "apis", api };
  }
  return { tab: "apis" };
}

export function routePath(r: BuilderRoute): string {
  if (r.tab !== "apis") return `${BASE}/${r.tab}`;
  if (!("api" in r)) return `${BASE}/apis`;
  const api = `${BASE}/apis/${encodeURIComponent(r.api)}`;
  return "records" in r ? `${api}/records/${encodeURIComponent(r.records)}` : api;
}

const subscribe = (f: () => void) => {
  window.addEventListener("popstate", f);
  return () => window.removeEventListener("popstate", f);
};

export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname, () => BASE);
}
