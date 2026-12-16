export const PVE_PATH = "/proxmox";

export type View = "overview" | "node" | "guests" | "storage" | "tasks";

export interface Route {
  view: View;
  /** The node id on a node page, the storage id on the storage page. */
  id: string | null;
}

export const nodePath = (id: string): string => `${PVE_PATH}/nodes/${encodeURIComponent(id)}`;
export const storagePath = (id?: string): string => (id ? `${PVE_PATH}/storage/${encodeURIComponent(id)}` : `${PVE_PATH}/storage`);
export const viewPath = (view: Exclude<View, "node">): string => (view === "overview" ? PVE_PATH : `${PVE_PATH}/${view}`);

export function parseRoute(path: string): Route {
  const rest = path.slice(PVE_PATH.length).split("/").filter(Boolean);
  const [head, id] = rest;
  const decoded = id ? safeDecode(id) : null;
  if (head === "nodes" && decoded) return { view: "node", id: decoded };
  if (head === "guests") return { view: "guests", id: null };
  if (head === "storage") return { view: "storage", id: decoded };
  if (head === "tasks") return { view: "tasks", id: null };
  return { view: "overview", id: null };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
