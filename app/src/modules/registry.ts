import type { ComponentType, LazyExoticComponent } from "react";
import { lazy } from "react";

export interface ModuleEntry {
  /** Server module id, also the prefix of its permissions. */
  id: string;
  name: string;
  /** Route prefix in the app. */
  path: string;
  /** The module's page, as `lazy(() => import("./<id>"))`; modules without one show a placeholder. */
  page?: LazyExoticComponent<ComponentType>;
  /** Shown only to people with the `admin` role. */
  admin?: boolean;
  /** The server module whose enabled state gates this page; defaults to `id`. */
  server?: string;
}

/**
 * Built-in module pages in nav order: the everyday pages, then work modules, then admin tools.
 * Add a module with one line here, in its place in that order.
 */
export const modules: readonly ModuleEntry[] = [
  { id: "tasks", name: "Tasks", path: "/tasks", page: lazy(() => import("./tasks")) },
  { id: "chat", name: "Chat", path: "/chat", page: lazy(() => import("./chat")) },
  { id: "docs", name: "Docs", path: "/docs", page: lazy(() => import("./docs")) },
  { id: "drive", name: "Drive", path: "/drive", page: lazy(() => import("./drive")) },
  { id: "meet", name: "Meetings", path: "/meetings", page: lazy(() => import("./meet")) },
  { id: "erp", name: "ERP", path: "/erp", page: lazy(() => import("./erp")) },
  { id: "expenses", name: "Expenses", path: "/expenses", page: lazy(() => import("./expenses")) },
  { id: "crm", name: "CRM", path: "/crm", page: lazy(() => import("./crm")) },
  { id: "sign", name: "Sign", path: "/sign", page: lazy(() => import("./sign")) },
  { id: "people", name: "People", path: "/people", page: lazy(() => import("./people")) },
  // Added modules go above this line, after the work modules (create-module puts its line here).
  { id: "connections", name: "Connections", path: "/connections", page: lazy(() => import("./connections")) },
  { id: "access", name: "Access", path: "/access", page: lazy(() => import("./access")) },
  { id: "passwords", name: "Passwords", path: "/passwords", page: lazy(() => import("./passwords")) },
  { id: "proxmox", name: "Proxmox", path: "/proxmox", page: lazy(() => import("./proxmox")) },
  { id: "builder", name: "Builder", path: "/builder", admin: true, server: "platform", page: lazy(() => import("./builder")) },
];

/** The module whose route prefix owns `path`, matching whole path segments only. */
export function moduleForPath(
  path: string,
  entries: readonly ModuleEntry[] = modules,
): ModuleEntry | undefined {
  return entries.find((entry) => path === entry.path || path.startsWith(`${entry.path}/`));
}
