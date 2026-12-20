/**
 * What the Drive routes ask of the file engine, in OMZ's terms. `opencloud.ts` answers it from OpenCloud as
 * the person; `fake-engine.ts` answers it from memory for tests and local previews. Every call names who acts: a person
 * (their OMZ id, which is also their sign-in subject), the module's own system identity, or nobody (public links).
 */

import type {
  DriveItem,
  DriveQuota,
  DriveSearchHit,
  DriveSpace,
  DriveTrashEntry,
  DriveVersion,
  ItemKind,
  LinkRole,
  MemberRole,
  PrincipalKind,
  ShareRole,
} from "./model.ts";

/** Who the engine call runs as. */
/** Who the engine sees: a person (a `leaver` for the hand-over: no permission check, no new account) or Drive itself. */
export type Who = { kind: "person"; person: string; leaver?: boolean } | { kind: "system" };

/** A person who is being deleted, as the hand-over reaches them. */
export function asLeaver(person: string): Who {
  return { kind: "person", person, leaver: true };
}

export function asPerson(person: string): Who {
  return { kind: "person", person };
}

export const SYSTEM: Who = { kind: "system" };

/** A person or group as the engine knows them. */
export interface EnginePrincipal {
  kind: PrincipalKind;
  /** The engine's own user or group id. */
  engine_id: string;
  name: string;
  /** A person's sign-in subject (their OMZ person id) when the engine reports it. */
  username: string | null;
  email: string | null;
}

export interface EngineShare {
  id: string;
  item_id: string;
  target: EnginePrincipal;
  role: ShareRole;
  expires_at: string | null;
  created_at: string | null;
}

export interface EngineMember {
  id: string;
  drive_id: string;
  target: EnginePrincipal;
  role: MemberRole;
  expires_at: string | null;
}

export interface EngineLink {
  id: string;
  item_id: string;
  /** The engine's link token: the last segment of its web URL. */
  token: string;
  role: LinkRole;
  has_password: boolean;
  expires_at: string | null;
  name: string | null;
  created_at: string | null;
}

export interface EngineSharedItem {
  item: DriveItem;
  shared_by: string | null;
  shared_at: string | null;
}

export interface Folder {
  folder: DriveItem;
  children: DriveItem[];
  /** From the drive root (or the highest folder the caller can open) to `folder`. */
  crumbs: { id: string; name: string }[];
}

/** Headers a download passes on to the engine. */
export interface ContentRequest {
  range?: string | null;
  ifRange?: string | null;
  ifNoneMatch?: string | null;
  signal?: AbortSignal | undefined;
}

export interface EngineIdentity {
  /** The engine's user id. */
  engine_user_id: string;
  personal_drive_id: string | null;
  display_name: string;
}

export interface EngineAppToken {
  id: string;
  label: string | null;
  created_at: string | null;
  expires_at: string | null;
}

export interface NewEngineAppToken extends EngineAppToken {
  token: string;
}

export interface PublicEntry {
  name: string;
  kind: ItemKind;
  size: number;
  mime_type: string | null;
  modified_at: string | null;
  path: string;
}

export interface PublicListing {
  name: string;
  kind: ItemKind;
  role: LinkRole;
  expires_at: string | null;
  items: PublicEntry[];
  /** The shared item and its drive, for the server to find the item's name; never sent to the visitor. */
  root?: { id: string; drive_id: string } | null;
}

/** An upload the engine holds open: its own address for the chunks, which never leaves the server. */
export interface EngineUpload {
  url: string;
}

/** What `handOver` made. */
export interface HandedOver {
  drive_id: string;
  folder_id: string;
  folder_name: string;
}

export interface Backend {
  /** Makes sure the engine knows the person (it creates them on first use) and answers their engine ids. */
  identity(who: Who, signal?: AbortSignal): Promise<EngineIdentity>;

  drives(who: Who, signal?: AbortSignal): Promise<DriveSpace[]>;
  drive(who: Who, driveId: string, signal?: AbortSignal): Promise<DriveSpace>;
  createDrive(who: Who, init: { name: string; description: string | null; quota: number | null }): Promise<DriveSpace>;
  updateDrive(
    who: Who,
    driveId: string,
    patch: { name?: string; description?: string | null; quota?: number | null },
  ): Promise<DriveSpace>;
  /** Deletes a shared drive for good. */
  deleteDrive(who: Who, driveId: string): Promise<void>;
  /** Deletes a personal drive for good (an admin removing a deleted person's files). */
  purgePersonalDrive(who: Who, driveId: string): Promise<void>;
  /** Every personal drive, for the system identity: drive id by owner engine user id. */
  personalDrives(who: Who): Promise<{ drive_id: string; owner_engine_id: string; quota: DriveQuota }[]>;

  members(who: Who, driveId: string): Promise<EngineMember[]>;
  addMember(who: Who, driveId: string, target: EnginePrincipal, role: MemberRole, expiresAt: string | null): Promise<EngineMember>;
  updateMember(who: Who, driveId: string, memberId: string, patch: { role?: MemberRole; expires_at?: string | null }): Promise<EngineMember>;
  removeMember(who: Who, driveId: string, memberId: string): Promise<void>;

  item(who: Who, itemId: string, signal?: AbortSignal): Promise<DriveItem>;
  list(who: Who, folderId: string, signal?: AbortSignal): Promise<Folder>;
  childByName(who: Who, folderId: string, name: string): Promise<DriveItem | null>;
  createFolder(who: Who, parentId: string, name: string): Promise<DriveItem>;
  /** Renames and/or moves inside the item's drive. */
  move(who: Who, itemId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem>;
  copy(who: Who, itemId: string, parentId: string, name: string): Promise<DriveItem>;
  /** To the trash. */
  remove(who: Who, itemId: string): Promise<void>;
  /** Stores a small file whole. `replace` false refuses a taken name with `already_exists`. */
  put(who: Who, parentId: string, name: string, body: Uint8Array, replace: boolean): Promise<DriveItem>;
  /** New content for a file; the old one becomes a version. */
  /**
   * New content for a file; the old content becomes a version. With `ifMatch` (the item's `etag`), only
   * while the file is still that version: otherwise `drive_changed` (412) and nothing is written.
   */
  replaceContent(who: Who, itemId: string, body: Uint8Array, ifMatch?: string | null): Promise<DriveItem>;
  /** The bytes as the engine answers them: status, length, range and type headers, streamed. Folders as zip. */
  content(who: Who, itemId: string, versionId: string | null, request: ContentRequest): Promise<Response>;
  /** A preview image, or `null` when the engine has none. */
  preview(who: Who, itemId: string, size: number, signal?: AbortSignal): Promise<Response | null>;

  uploadStart(who: Who, parentId: string, name: string, size: number): Promise<EngineUpload>;
  /** Sends bytes at `offset`; answers the new offset. */
  uploadChunk(who: Who, upload: EngineUpload, offset: number, body: ReadableStream<Uint8Array> | Uint8Array, length: number, signal?: AbortSignal): Promise<number>;
  uploadOffset(who: Who, upload: EngineUpload): Promise<number>;
  uploadCancel(who: Who, upload: EngineUpload): Promise<void>;

  shares(who: Who, itemId: string): Promise<{ shares: EngineShare[]; links: EngineLink[] }>;
  share(who: Who, itemId: string, target: EnginePrincipal, role: ShareRole, expiresAt: string | null): Promise<EngineShare>;
  updateShare(who: Who, itemId: string, shareId: string, patch: { role?: ShareRole; expires_at?: string | null }): Promise<EngineShare>;
  unshare(who: Who, itemId: string, shareId: string): Promise<void>;
  createLink(
    who: Who,
    itemId: string,
    init: { role: LinkRole; password: string | null; expires_at: string | null; name: string | null },
  ): Promise<EngineLink>;
  updateLink(
    who: Who,
    itemId: string,
    linkId: string,
    patch: { role?: LinkRole; password?: string | null; expires_at?: string | null; name?: string | null },
  ): Promise<EngineLink>;
  deleteLink(who: Who, itemId: string, linkId: string): Promise<void>;
  sharedWithMe(who: Who): Promise<EngineSharedItem[]>;

  trash(who: Who, driveId: string): Promise<DriveTrashEntry[]>;
  restore(who: Who, driveId: string, entryId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem>;
  trashDelete(who: Who, driveId: string, entryId: string): Promise<void>;
  trashEmpty(who: Who, driveId: string): Promise<void>;

  versions(who: Who, itemId: string): Promise<DriveVersion[]>;
  restoreVersion(who: Who, itemId: string, versionId: string): Promise<DriveItem>;

  search(who: Who, query: { q: string; drive_id: string | null; content: boolean; limit: number }): Promise<DriveSearchHit[]>;

  /** A group by its name, as the engine knows it (made when a member first signed in). */
  group(who: Who, name: string): Promise<EnginePrincipal | null>;
  /** A user by their engine id. */
  user(who: Who, engineUserId: string): Promise<EnginePrincipal | null>;

  appTokens(who: Who): Promise<EngineAppToken[]>;
  createAppToken(who: Who, expiresInDays: number, label: string | null): Promise<NewEngineAppToken>;
  deleteAppToken(who: Who, id: string): Promise<void>;

  publicListing(token: string, password: string | null, path: string): Promise<PublicListing>;
  publicContent(token: string, password: string | null, path: string, request: ContentRequest): Promise<Response>;
  publicUpload(token: string, password: string | null, name: string, body: Uint8Array): Promise<void>;

  /**
   * As the leaver: makes a folder named `folderName` (or `folderName (2)`, …) at their personal drive's root, moves
   * everything else there and shares it with `receiver` as editor.
   */
  handOver(leaver: Who, receiver: EnginePrincipal, folderName: string): Promise<HandedOver>;
}

/** Whether two entity tags name the same version: quotes and a weak `W/` prefix aside. */
export function sameEtag(a: string, b: string): boolean {
  return bareEtag(a) === bareEtag(b);
}

const bareEtag = (tag: string): string => tag.trim().replace(/^W\//u, "").replace(/^"|"$/gu, "");

/** An entity tag as HTTP wants it, quoted. */
export function quotedEtag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('"') || trimmed.startsWith("W/") ? trimmed : `"${trimmed}"`;
}
