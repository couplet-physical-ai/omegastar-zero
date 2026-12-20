// Typed calls for `/api/v1/drive/*` (contract/drive.md), all through the app's API client and transport.
import { ApiError, activeTransport, api, parseResponse, withQuery } from "../../api/client";
import type {
  DriveAppToken,
  DriveComment,
  DriveDownloadLink,
  DriveFolderPage,
  DriveHandover,
  DriveItem,
  DriveLink,
  DriveMember,
  DrivePatch,
  DrivePublicLink,
  DriveQuota,
  DriveSearchHit,
  DriveSettings,
  DriveShare,
  DriveSharedItem,
  DriveSpace,
  DriveStatus,
  DriveSyncInfo,
  DriveTextFile,
  DriveTrashEntry,
  DriveUpload,
  DriveVersion,
  LinkPatch,
  MemberRole,
  NewDrive,
  NewLink,
  NewMember,
  NewShare,
  NewUpload,
  Page,
  ShareRole,
} from "./types";

export const DRIVE_ROOT = "/api/v1/drive";

/** A public link call: the password travels in `X-Drive-Password`, never in the address. */
async function withPassword<T>(method: string, path: string, password?: string, body?: Uint8Array, contentType?: string): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (password) headers["X-Drive-Password"] = password;
  if (contentType) headers["Content-Type"] = contentType;
  let response;
  try {
    response = await activeTransport().request(method, path, headers, body);
  } catch (error) {
    throw new ApiError(0, "network_error", error instanceof Error ? error.message : String(error), "Check that the server is reachable.");
  }
  return parseResponse<T>(response);
}
/** In a `drive_id`, the caller's personal drive. */
export const PERSONAL = "personal";
/** The most a list asks for in one page. */
export const PAGE_LIMIT = 200;

const enc = encodeURIComponent;
const item = (id: string) => `${DRIVE_ROOT}/items/${enc(id)}`;
const drive = (id: string) => `${DRIVE_ROOT}/drives/${enc(id)}`;

/** The server path of an upload session; tus speaks to it directly. */
export const uploadPath = (id: string): string => `${DRIVE_ROOT}/uploads/${enc(id)}`;
/** An image of the item the engine made, `size` pixels on its long edge. */
export const previewPath = (id: string, size = 256): string => withQuery(`${item(id)}/preview`, { size });
/** The bytes of a file, for in-app viewers that read through the transport. */
export const contentPath = (id: string): string => `${item(id)}/content`;
/** A public link's bytes, for a plain download link on the public page. */
export const publicContentPath = (token: string, path?: string, password?: string): string =>
  withQuery(`${DRIVE_ROOT}/public/${enc(token)}/content`, { path: path && path !== "/" ? path : undefined, password: password || undefined });

export interface Cursor {
  cursor?: string | null;
  limit?: number;
}

export const driveApi = {
  drives: (query: Cursor = {}) => api.get<Page<DriveSpace>>(`${DRIVE_ROOT}/drives`, { limit: PAGE_LIMIT, ...query }),
  drive: (id: string) => api.get<DriveSpace>(drive(id)),
  createDrive: (body: NewDrive) => api.post<DriveSpace>(`${DRIVE_ROOT}/drives`, body),
  updateDrive: (id: string, patch: DrivePatch) => api.patch<DriveSpace>(drive(id), patch),
  deleteDrive: (id: string) => api.del<void>(drive(id)),
  members: (id: string) => api.get<Page<DriveMember>>(`${drive(id)}/members`, { limit: PAGE_LIMIT }),
  addMember: (id: string, body: NewMember) => api.post<DriveMember>(`${drive(id)}/members`, body),
  updateMember: (id: string, member: string, patch: { role?: MemberRole; expires_at?: string | null }) =>
    api.patch<DriveMember>(`${drive(id)}/members/${enc(member)}`, patch),
  removeMember: (id: string, member: string) => api.del<void>(`${drive(id)}/members/${enc(member)}`),

  items: (driveId: string, parentId: string | null, query: Cursor = {}) =>
    api.get<DriveFolderPage>(`${DRIVE_ROOT}/items`, { drive_id: driveId, parent_id: parentId ?? undefined, limit: PAGE_LIMIT, ...query }),
  item: (id: string) => api.get<DriveItem>(item(id)),
  createFolder: (driveId: string, parentId: string | null, name: string) =>
    api.post<DriveItem>(`${DRIVE_ROOT}/folders`, { drive_id: driveId, parent_id: parentId, name }),
  rename: (id: string, name: string) => api.patch<DriveItem>(item(id), { name }),
  move: (id: string, parentId: string) => api.patch<DriveItem>(item(id), { parent_id: parentId }),
  copy: (id: string, parentId: string, driveId?: string, name?: string) =>
    api.post<DriveItem>(`${item(id)}/copy`, { parent_id: parentId, ...(driveId ? { drive_id: driveId } : {}), ...(name ? { name } : {}) }),
  remove: (id: string) => api.del<void>(item(id)),
  text: (id: string, maxBytes?: number) => api.get<DriveTextFile>(`${item(id)}/text`, { max_bytes: maxBytes }),
  link: (id: string, versionId?: string) => api.post<DriveDownloadLink>(`${item(id)}/link`, versionId ? { version_id: versionId } : {}),

  createUpload: (body: NewUpload) => api.post<DriveUpload>(`${DRIVE_ROOT}/uploads`, body),
  uploads: () => api.get<Page<DriveUpload>>(`${DRIVE_ROOT}/uploads`, { limit: PAGE_LIMIT }),
  upload: (id: string) => api.get<DriveUpload>(uploadPath(id)),
  cancelUpload: (id: string) => api.del<void>(uploadPath(id)),

  shared: (query: Cursor = {}) => api.get<Page<DriveSharedItem>>(`${DRIVE_ROOT}/shared`, { limit: PAGE_LIMIT, ...query }),
  shares: (id: string) => api.get<Page<DriveShare>>(`${item(id)}/shares`, { limit: PAGE_LIMIT }),
  share: (id: string, body: NewShare) => api.post<DriveShare>(`${item(id)}/shares`, body),
  updateShare: (id: string, share: string, patch: { role?: ShareRole; expires_at?: string | null }) =>
    api.patch<DriveShare>(`${item(id)}/shares/${enc(share)}`, patch),
  unshare: (id: string, share: string) => api.del<void>(`${item(id)}/shares/${enc(share)}`),
  links: (id: string) => api.get<Page<DriveLink>>(`${item(id)}/links`, { limit: PAGE_LIMIT }),
  createLink: (id: string, body: NewLink) => api.post<DriveLink>(`${item(id)}/links`, body),
  updateLink: (id: string, link: string, patch: LinkPatch) => api.patch<DriveLink>(`${item(id)}/links/${enc(link)}`, patch),
  deleteLink: (id: string, link: string) => api.del<void>(`${item(id)}/links/${enc(link)}`),

  trash: (driveId: string, query: Cursor = {}) => api.get<Page<DriveTrashEntry>>(`${drive(driveId)}/trash`, { limit: PAGE_LIMIT, ...query }),
  restore: (driveId: string, entry: string, body: { parent_id?: string; name?: string } = {}) =>
    api.post<DriveItem>(`${drive(driveId)}/trash/${enc(entry)}/restore`, body),
  deleteForever: (driveId: string, entry: string) => api.del<void>(`${drive(driveId)}/trash/${enc(entry)}`),
  emptyTrash: (driveId: string) => api.del<void>(`${drive(driveId)}/trash`),

  versions: (id: string) => api.get<Page<DriveVersion>>(`${item(id)}/versions`, { limit: PAGE_LIMIT }),
  restoreVersion: (id: string, version: string) => api.post<DriveItem>(`${item(id)}/versions/${enc(version)}/restore`),

  search: (q: string, options: { driveId?: string; content?: boolean; cursor?: string | null } = {}) =>
    api.get<Page<DriveSearchHit>>(`${DRIVE_ROOT}/search`, {
      q,
      drive_id: options.driveId,
      content: options.content === false ? "false" : undefined,
      cursor: options.cursor ?? undefined,
      limit: 100,
    }),
  quota: () => api.get<DriveQuota>(`${DRIVE_ROOT}/quota`),

  comments: (id: string) => api.get<Page<DriveComment>>(`${item(id)}/comments`, { limit: PAGE_LIMIT }),
  comment: (id: string, body: string) => api.post<DriveComment>(`${item(id)}/comments`, { body }),
  editComment: (id: string, comment: string, body: string) => api.patch<DriveComment>(`${item(id)}/comments/${enc(comment)}`, { body }),
  deleteComment: (id: string, comment: string) => api.del<void>(`${item(id)}/comments/${enc(comment)}`),

  handovers: (all = false) => api.get<Page<DriveHandover>>(`${DRIVE_ROOT}/handovers`, { all: all ? "true" : undefined, limit: PAGE_LIMIT }),
  pendingHandovers: () => api.get<Page<DriveHandover>>(`${DRIVE_ROOT}/handovers`, { status: "pending", limit: PAGE_LIMIT }),
  assignHandover: (id: string, receiver: string) => api.post<DriveHandover>(`${DRIVE_ROOT}/handovers/${enc(id)}/assign`, { receiver }),
  deleteHandover: (id: string) => api.del<void>(`${DRIVE_ROOT}/handovers/${enc(id)}`),

  sync: () => api.get<DriveSyncInfo>(`${DRIVE_ROOT}/sync`),
  appTokens: () => api.get<Page<DriveAppToken>>(`${DRIVE_ROOT}/app-tokens`, { limit: PAGE_LIMIT }),
  createAppToken: (body: { label?: string | null; expires_in_days?: number | null }) => api.post<DriveAppToken>(`${DRIVE_ROOT}/app-tokens`, body),
  deleteAppToken: (id: string) => api.del<void>(`${DRIVE_ROOT}/app-tokens/${enc(id)}`),

  publicLink: (token: string, path?: string, password?: string) =>
    withPassword<DrivePublicLink>("GET", withQuery(`${DRIVE_ROOT}/public/${enc(token)}`, { path: path && path !== "/" ? path : undefined }), password),
  async publicUpload(token: string, file: File, password?: string): Promise<{ name: string }> {
    const form = new FormData();
    form.append("file", file, file.name);
    const encoded = new Response(form);
    const type = encoded.headers.get("content-type") ?? "multipart/form-data";
    return withPassword("POST", `${DRIVE_ROOT}/public/${enc(token)}/files`, password, new Uint8Array(await encoded.arrayBuffer()), type);
  },

  adminStatus: () => api.get<DriveStatus>(`${DRIVE_ROOT}/admin/status`),
  adminInstall: (body: { storage_class?: string | null; size_gib?: number | null } = {}) => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/install`, body),
  adminEnable: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/enable`),
  adminDisable: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/disable`),
  adminReconfigure: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/reconfigure`),
  adminRemove: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/remove`),
  adminPurge: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/purge`, { confirm: "drive" }),
  adminSettings: () => api.get<DriveSettings>(`${DRIVE_ROOT}/admin/settings`),
  adminSetSettings: (patch: Partial<DriveSettings>) => api.patch<DriveSettings>(`${DRIVE_ROOT}/admin/settings`, patch),
  adminQuota: (person: string) => api.get<DriveQuota>(`${DRIVE_ROOT}/admin/quota/${enc(person)}`),
  adminSetQuota: (person: string, total: number | null) => api.put<DriveQuota>(`${DRIVE_ROOT}/admin/quota/${enc(person)}`, { total }),
  adminRotate: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/secrets/rotate`),
  adminSync: () => api.post<DriveStatus>(`${DRIVE_ROOT}/admin/sync`),

  /** Follows `GET /events` until the returned function runs. */
  events: (onData: (data: unknown) => void) => api.events(`${DRIVE_ROOT}/events`, onData),
};

/** The states contract/drive.md names before Drive can be used. */
export type Readiness = "not_installed" | "not_ready" | "off" | "busy" | "unavailable";

/** Which "not ready" state an error answer means, or null for any other failure. */
export function readinessOf(error: unknown): Readiness | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "drive_not_installed") return "not_installed";
  if (error.code === "drive_not_ready") return "not_ready";
  if (error.code === "drive_off") return "off";
  if (error.code === "drive_busy") return "busy";
  if (error.code === "drive_unavailable") return "unavailable";
  return null;
}

/** A person-readable line for a failed call: the message, then the hint. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return [sentence(error.message), error.hint].filter(Boolean).join(" ");
  return error instanceof Error ? error.message : String(error);
}

const sentence = (text: string): string => {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const first = trimmed[0]?.toUpperCase() ?? "";
  const body = `${first}${trimmed.slice(1)}`;
  return /[.!?]$/.test(body) ? body : `${body}.`;
};

/** Whether `error` is the API's answer with `code`. */
export const isCode = (error: unknown, code: string): boolean => error instanceof ApiError && error.code === code;

/** How long a request started ahead stays, once answered, for the component that reads it (ms). */
export const EARLY_MS = 3_000;

const early = new Map<string, { at: number; settled: boolean; answer: Promise<unknown> }>();

/**
 * Starts `load` now, for a component that mounts later (the page's readiness probe runs meanwhile).
 * Its answer goes to the first [`takeEarly`] of `key`, while it is out or within [`EARLY_MS`] of answering.
 */
export function startEarly<T>(key: string, load: () => Promise<T>): Promise<T> {
  const answer = load();
  const entry = { at: performance.now(), settled: false, answer: answer as Promise<unknown> };
  const settle = () => {
    entry.at = performance.now();
    entry.settled = true;
  };
  answer.then(settle, settle);
  early.set(key, entry);
  return answer;
}

/**
 * The answer [`startEarly`] began for `key`, once; otherwise `load()`. An early answer that Drive was not ready
 * (it went out beside the readiness probe) is asked for once more; any other refusal stands.
 */
export function takeEarly<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = early.get(key);
  early.delete(key);
  if (hit === undefined || (hit.settled && performance.now() - hit.at >= EARLY_MS)) return load();
  return (hit.answer as Promise<T>).catch((error: unknown) => (readinessOf(error) === null ? Promise.reject(error) : load()));
}

/** What a file's open reads first, by the keys [`takeEarly`] takes them under. */
export const earlyKey = {
  /** `GET /drive/items/{id}`, as FileView reads it. */
  item: (id: string): string => `item/${id}`,
  /** `GET /drive/items/{id}/live/base`, the content an editor's room is built on. */
  bytes: (id: string): string => `base/${id}`,
};

/** Drive's screens that are up; each reads for itself, so nothing is started ahead for them. */
let screens = 0;

/** Drive's screens are up (its provider mounted); answers a function that says they went. */
export function screensUp(): () => void {
  screens += 1;
  let up = true;
  return () => {
    if (up) screens -= 1;
    up = false;
  };
}

/**
 * Whether Drive's screens are not up yet, so what they read first may start ahead of them.
 * Once they are up, a screen asks before its page's effects run, and a start would ask twice.
 */
export const beforeScreens = (): boolean => screens === 0;

/**
 * The requests a Drive page reads first, started with its readiness probe instead of after it.
 * Returns the folder listing it started, or null when the folder is asked for later.
 * Once Drive's screens are up, nothing starts: they read for themselves.
 */
export function startPage(route: { driveId: string; folderId: string | null }): Promise<unknown> | null {
  if (!beforeScreens()) return null;
  startEarly("drives", () => driveApi.drives());
  startEarly("handovers", () => driveApi.handovers());
  // A drive's root is asked for by its id until the drives are known: only "personal" and folders start early.
  if (route.driveId === "personal" && route.folderId === null) return startEarly("items/personal/", () => driveApi.items("personal", null));
  if (route.folderId !== null) return startEarly(`items/${route.driveId}/${route.folderId}`, () => driveApi.items(route.driveId, route.folderId));
  return null;
}
