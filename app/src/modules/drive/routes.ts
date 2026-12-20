// The app paths under `/drive` (contract/drive.md, "App routes"), read and written in one place.

export const DRIVE_PATH = "/drive";

export type DriveRoute =
  /** A folder of a drive; `folderId` null is the drive's root. `/drive` is the personal drive's root. */
  | { view: "folder"; driveId: string; folderId: string | null }
  /** One item: a folder opens, a file opens its preview with comments. */
  | { view: "item"; id: string }
  | { view: "shared" }
  | { view: "drives" }
  | { view: "trash"; driveId: string }
  | { view: "search" }
  | { view: "sync" }
  | { view: "admin" }
  | { view: "public"; token: string }
  | { view: "unknown" };

const decode = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/** Reads an app path under `/drive`; the query (`?q=`) is read separately. */
export function parseRoute(path: string): DriveRoute {
  if (path !== DRIVE_PATH && !path.startsWith(`${DRIVE_PATH}/`)) return { view: "unknown" };
  const parts = path.slice(DRIVE_PATH.length).split("/").filter(Boolean).map(decode);
  const [section, first, second, ...rest] = parts;
  if (!section) return { view: "folder", driveId: "personal", folderId: null };
  if (rest.length) return { view: "unknown" };
  switch (section) {
    case "drives":
      if (!first) return { view: "drives" };
      return { view: "folder", driveId: first, folderId: second ?? null };
    case "items":
      return first && !second ? { view: "item", id: first } : { view: "unknown" };
    case "shared":
      return first ? { view: "unknown" } : { view: "shared" };
    case "trash":
      if (second) return { view: "unknown" };
      return { view: "trash", driveId: first ?? "personal" };
    case "search":
      return first ? { view: "unknown" } : { view: "search" };
    case "sync":
      return first ? { view: "unknown" } : { view: "sync" };
    case "admin":
      return first ? { view: "unknown" } : { view: "admin" };
    case "s":
      return first && !second ? { view: "public", token: first } : { view: "unknown" };
    default:
      return { view: "unknown" };
  }
}

const enc = encodeURIComponent;

export const paths = {
  mine: () => DRIVE_PATH,
  folder: (driveId: string, folderId?: string | null) =>
    driveId === "personal" && !folderId ? DRIVE_PATH : `${DRIVE_PATH}/drives/${enc(driveId)}${folderId ? `/${enc(folderId)}` : ""}`,
  item: (id: string) => `${DRIVE_PATH}/items/${enc(id)}`,
  shared: () => `${DRIVE_PATH}/shared`,
  drives: () => `${DRIVE_PATH}/drives`,
  trash: (driveId = "personal") => (driveId === "personal" ? `${DRIVE_PATH}/trash` : `${DRIVE_PATH}/trash/${enc(driveId)}`),
  search: (q: string) => `${DRIVE_PATH}/search?q=${enc(q)}`,
  sync: () => `${DRIVE_PATH}/sync`,
  admin: () => `${DRIVE_PATH}/admin`,
  public: (token: string) => `${DRIVE_PATH}/s/${enc(token)}`,
};

/** The top section a route belongs to, for the section links. */
export type Section = "mine" | "shared" | "drives" | "trash" | "search" | "sync" | "admin" | null;

export function sectionOf(route: DriveRoute, personalDriveId: string | null): Section {
  switch (route.view) {
    case "folder":
      return route.driveId === "personal" || route.driveId === personalDriveId ? "mine" : null;
    case "shared":
    case "drives":
    case "trash":
    case "search":
    case "sync":
    case "admin":
      return route.view === "shared" ? "shared" : route.view;
    default:
      return null;
  }
}
