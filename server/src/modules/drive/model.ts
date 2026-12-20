/**
 * The shapes of `contract/drive.md` in their wire form, the request bodies the routes validate, the limits
 * and the error codes of the Drive module. Keys stay snake_case, as the API sends them. Frozen for the v0.3.0 build:
 * workers import from here and keep their own helper types in their own files.
 */

import { z } from "zod";

import { OmzError, serde } from "../../core/index.ts";

/** A field where `null` clears and a missing field leaves things as they are (`Option<Option<T>>`). */
const clearable = <T extends z.ZodType>(schema: T) => serde(schema.nullish(), { doubleOption: true });

/** Module id: the URL segment `/api/v1/drive`, the permission prefix `drive:` and the table prefix `omz.drive_`. */
export const ID = "drive";
export const BASE = "/api/v1/drive";

export const READ = "drive:read";
export const WRITE = "drive:write";
export const ADMIN = "drive:admin";
/** Public links; registered as an extra permission of the module, granted to `member` by default. */
export const SHARE_PUBLIC = "drive:share_public";

/** In a `drive_id`, the caller's personal drive. */
export const PERSONAL = "personal";

/** K3s service name, container name of the engine, its port and the host prefix of the sync host. */
export const SERVICE = "omz-drive";
export const CONTAINER = "drive";
export const PORT = 9200;
export const HOST = "drive";

/** Settings keys. */
export const ENGINE_SETTING = "drive.engine";
export const SETTINGS_SETTING = "drive.settings";

export const MIB = 1024 * 1024;
/** Largest file `files_upload`, `files_replace` and `public_upload` take in one request. */
export const MAX_UPLOAD_BYTES = 32 * MIB;
/** Largest chunk `uploads_put` takes. */
export const MAX_CHUNK_BYTES = 8 * MIB;
/** How long a `files_link` download link works. */
export const LINK_TTL_SECONDS = 300;
/** An unfinished upload is dropped this long after its last chunk. */
export const UPLOAD_TTL_SECONDS = 24 * 3600;
/** `files_text`: default and largest `max_bytes`. */
export const TEXT_DEFAULT_BYTES = MIB;
export const TEXT_MAX_BYTES = 4 * MIB;
/** `previews_get`: smallest, largest and default edge in pixels. */
export const PREVIEW_MIN = 32;
export const PREVIEW_MAX = 1024;
export const PREVIEW_DEFAULT = 256;
/** Longest comment body, in characters. */
export const MAX_COMMENT = 10_000;
/** Longest file, folder or drive name, in characters. */
export const MAX_NAME = 255;
/** Default size of the data volume made at install. */
export const DEFAULT_SIZE_GIB = 100;

// ---- answers ----

export type QuotaState = "normal" | "nearing" | "critical" | "exceeded";
export type DriveKind = "personal" | "shared";
export type ItemKind = "file" | "folder";
/** A person's role on a shared drive (manager on their own personal drive). */
export type MemberRole = "viewer" | "editor" | "manager";
/** A share of one file or folder. */
export type ShareRole = "viewer" | "editor";
/** A public link: see, change, or only add files (folders). */
export type LinkRole = "view" | "edit" | "upload";
export type PrincipalKind = "person" | "group";
export type Phase = "absent" | "installing" | "installed" | "failed";

export interface DriveQuota {
  /** `null`: no limit. */
  total: number | null;
  used: number;
  remaining: number | null;
  state: QuotaState;
}

export interface DriveSpace {
  id: string;
  kind: DriveKind;
  name: string;
  description: string | null;
  root_id: string;
  quota: DriveQuota;
  role: MemberRole;
  /** The person whose personal drive it is; `null` for shared drives. */
  owner_id: string | null;
  created_at: string | null;
  modified_at: string | null;
}

export interface DriveHandoverRef {
  id: string;
  from_name: string;
}

export interface DriveItem {
  id: string;
  drive_id: string;
  parent_id: string | null;
  name: string;
  /** Path inside the drive: `/` for the root, `/Plans/q1.txt`. */
  path: string;
  kind: ItemKind;
  size: number;
  mime_type: string | null;
  etag: string | null;
  modified_at: string | null;
  /** Display name of whoever changed it last. */
  modified_by: string | null;
  can_edit: boolean;
  can_share: boolean;
  can_delete: boolean;
  /** It has shares or links. */
  shared: boolean;
  has_preview: boolean;
  /** Set on a hand-over folder listed in its receiver's personal drive root. */
  handover: DriveHandoverRef | null;
}

export interface DriveCrumb {
  id: string;
  name: string;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface DriveFolderPage extends Page<DriveItem> {
  folder: DriveItem;
  /** From the drive root to `folder`, both included. */
  crumbs: DriveCrumb[];
}

export interface DrivePrincipal {
  kind: PrincipalKind;
  /** OMZ person id, or People team or department id. */
  id: string;
  name: string;
  email: string | null;
}

export interface DriveShare {
  id: string;
  item_id: string;
  target: DrivePrincipal;
  role: ShareRole;
  expires_at: string | null;
  created_at: string | null;
}

export interface DriveMember {
  id: string;
  drive_id: string;
  target: DrivePrincipal;
  role: MemberRole;
  expires_at: string | null;
}

export interface DriveLink {
  id: string;
  item_id: string;
  /** `<server>/drive/s/<token>`: OMZ's public link page. */
  url: string;
  role: LinkRole;
  has_password: boolean;
  expires_at: string | null;
  name: string | null;
  created_at: string | null;
}

export interface DriveSharedItem {
  item: DriveItem;
  shared_by: string | null;
  shared_at: string | null;
}

export interface DriveTrashEntry {
  id: string;
  drive_id: string;
  name: string;
  kind: ItemKind;
  size: number;
  original_path: string;
  deleted_at: string | null;
}

export interface DriveVersion {
  id: string;
  item_id: string;
  size: number;
  modified_at: string | null;
  modified_by: string | null;
}

export interface DriveSearchHit {
  item: DriveItem;
  /** Plain text around a content match. */
  snippet: string | null;
}

export interface DriveTextFile {
  item_id: string;
  text: string;
  truncated: boolean;
  size: number;
  mime_type: string | null;
}

export interface DriveDownloadLink {
  /** `<server>/api/v1/drive/dl/<token>`. */
  url: string;
  expires_at: string;
}

export interface DriveUpload {
  id: string;
  drive_id: string;
  parent_id: string;
  name: string;
  size: number;
  offset: number;
  done: boolean;
  item: DriveItem | null;
  expires_at: string;
  created_at: string;
}

export interface DriveComment {
  id: string;
  item_id: string;
  /** `null` once the author was deleted. */
  author_id: string | null;
  author_name: string;
  /** Plain text with mentions in the mention markup. */
  body: string;
  created_at: string;
  edited_at: string | null;
}

export interface DriveHandover {
  id: string;
  /** `pending`: kept for an admin to hand over or discard; `open`: in the receiver's drive; `removed`: closed. */
  status: "pending" | "open" | "removed";
  leaver_id: string;
  leaver_name: string;
  leaver_email: string | null;
  /** `null` while pending. */
  receiver_id: string | null;
  receiver_name: string | null;
  /** The leaver's personal drive, which holds the folder; `null` when Drive has not seen it yet. */
  drive_id: string | null;
  folder_id: string | null;
  folder_name: string | null;
  /** Why a pending hand-over waits. */
  reason: string | null;
  created_by: string | null;
  created_at: string;
  removed_at: string | null;
}

export interface DriveAppToken {
  id: string;
  label: string | null;
  created_at: string | null;
  expires_at: string | null;
  /** Only in the answer of `app_tokens_create`. */
  token: string | null;
}

export interface DriveSyncInfo {
  /** The address to enter in the desktop and phone apps; `null` before install. */
  url: string | null;
  ready: boolean;
  /** The server has no domain, so phone apps cannot connect (they refuse self-signed certificates). */
  needs_domain: boolean;
  /** The user name for app tokens. */
  username: string | null;
}

export interface DriveStorage {
  storage_class: string | null;
  size_gib: number;
  /** Bytes Drive's files take on the volume. */
  used: number | null;
  /** Bytes free on the volume (a storage class that does not enforce sizes shows the disk's free space). */
  free: number | null;
}

export interface DriveStatus {
  phase: Phase;
  enabled: boolean;
  ready: boolean;
  busy: boolean;
  message: string | null;
  image: string;
  sync_url: string | null;
  storage: DriveStorage;
  /** People OMZ has made engine accounts for. */
  people: number;
  default_quota: number | null;
}

export interface DriveSettings {
  default_quota: number | null;
  storage_class: string | null;
  size_gib: number;
  /** Where Drive's backups go, an absolute directory; `null`: `<data_dir>/backups/drive`. */
  backup_dir: string | null;
}

export interface DrivePublicItem {
  name: string;
  kind: ItemKind;
  size: number;
  mime_type: string | null;
  modified_at: string | null;
  /** Path inside the link, `/` for its root. */
  path: string;
}

export interface DrivePublicLink {
  name: string;
  kind: ItemKind;
  role: LinkRole;
  expires_at: string | null;
  /** A folder's content at `path`; empty for a file. */
  items: DrivePublicItem[];
}

/** What `drive.events` sends as the data of a `change` event. */
export interface DriveChange {
  kind: "items" | "shares" | "drives" | "comments" | "trash";
  drive_id: string | null;
  item_id: string | null;
}

// ---- request bodies and queries (unknown fields refused) ----

const id = z.string().min(1).max(512);
const driveId = id.describe("A drive id, or `personal` for your personal drive. Default `personal`.");
const timestamp = z.iso.datetime({ offset: true });
const nameText = z.string().describe(`1 to ${MAX_NAME} characters; no slash, backslash or control characters.`);
const bytes = z.number().int().min(0);

export const ShareRoleSchema = z.enum(["viewer", "editor"]);
export const MemberRoleSchema = z.enum(["viewer", "editor", "manager"]);
export const LinkRoleSchema = z.enum(["view", "edit", "upload"]);

export const NewDrive = z.strictObject({
  name: nameText,
  description: z.string().max(2000).nullish(),
  quota: bytes.nullish().describe("Bytes; needs drive:admin. Left out: the engine's default."),
});

export const DrivePatch = z.strictObject({
  name: nameText.nullish(),
  description: z.string().max(2000).nullish(),
  quota: clearable(bytes).describe("Bytes, or null for no limit; needs drive:admin."),
});

export const NewMember = z.strictObject({
  person_id: z.uuid().nullish(),
  group_id: z.string().min(1).max(200).nullish(),
  role: MemberRoleSchema,
  expires_at: timestamp.nullish(),
});

export const MemberPatch = z.strictObject({
  role: MemberRoleSchema.nullish(),
  expires_at: clearable(timestamp),
});

export const ItemsQuery = z.object({
  drive_id: driveId.optional(),
  parent_id: id.optional().describe("A folder id; the drive's root when left out."),
});

export const NewFolder = z.strictObject({
  drive_id: driveId.nullish(),
  parent_id: id.nullish(),
  name: nameText,
});

export const ItemPatch = z.strictObject({
  name: nameText.nullish(),
  parent_id: id.nullish().describe("Move into this folder of the same drive."),
});

export const CopyItem = z.strictObject({
  parent_id: id,
  drive_id: driveId.nullish().describe("The drive of parent_id when it is another drive."),
  name: nameText.nullish(),
});

export const TextQuery = z.object({
  max_bytes: z.coerce.number().int().min(1).max(TEXT_MAX_BYTES).optional(),
});

export const NewDownloadLink = z.strictObject({
  version_id: id.nullish(),
});

export const PreviewQuery = z.object({
  size: z.coerce.number().int().min(PREVIEW_MIN).max(PREVIEW_MAX).optional(),
});

export const NewUpload = z.strictObject({
  drive_id: driveId.nullish(),
  parent_id: id.nullish(),
  name: nameText,
  size: bytes,
  replace: z.boolean().nullish().describe("Store as a new version of a file with the same name."),
});

export const NewShare = z.strictObject({
  person_id: z.uuid().nullish(),
  group_id: z.string().min(1).max(200).nullish(),
  role: ShareRoleSchema,
  expires_at: timestamp.nullish(),
});

export const SharePatch = z.strictObject({
  role: ShareRoleSchema.nullish(),
  expires_at: clearable(timestamp),
});

export const NewLink = z.strictObject({
  role: LinkRoleSchema,
  password: z.string().min(1).max(200).nullish(),
  expires_at: timestamp.nullish(),
  name: z.string().max(200).nullish(),
});

export const LinkPatch = z.strictObject({
  role: LinkRoleSchema.nullish(),
  password: clearable(z.string().min(1).max(200)),
  expires_at: clearable(timestamp),
  name: clearable(z.string().max(200)),
});

export const PublicQuery = z.object({
  path: z.string().max(4096).optional(),
  password: z.string().max(200).optional(),
});

export const RestoreTrash = z.strictObject({
  parent_id: id.nullish(),
  name: nameText.nullish(),
});

export const SearchQuery = z.object({
  q: z.string().min(1).max(500),
  drive_id: driveId.optional(),
  content: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
});

export const NewComment = z.strictObject({
  body: z.string().describe(`1 to ${MAX_COMMENT} characters; mentions as @[Name](person:<id>).`),
});

export const NewAppToken = z.strictObject({
  label: z.string().max(100).nullish(),
  expires_in_days: z.number().int().min(1).max(365).nullish(),
});

export const HandoversQuery = z.object({
  all: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  status: z.enum(["pending", "open"]).optional(),
});

export const AssignHandover = z.strictObject({
  receiver: z.string().min(1).max(320).describe("Who receives the files: a person id or email."),
});

export const InstallBody = z.strictObject({
  storage_class: z.string().min(1).max(253).nullish(),
  size_gib: z.number().int().min(1).max(1_000_000).nullish(),
});

export const PurgeBody = z.strictObject({
  confirm: z.string(),
});

export const SettingsPatch = z.strictObject({
  default_quota: clearable(bytes),
  storage_class: clearable(z.string().min(1).max(253)),
  size_gib: z.number().int().min(1).max(1_000_000).nullish(),
  backup_dir: clearable(z.string().min(1).max(4096)),
});

export const QuotaBody = z.strictObject({
  total: serde(bytes.nullable(), { doubleOption: true }),
});

// ---- checks ----

/** The name as given; `400 drive_invalid_name` on `field` unless it follows the contract's rule. */
export function checkName(value: string, field = "name"): string {
  const length = [...value].length;
  const bad =
    length === 0 ||
    length > MAX_NAME ||
    value === "." ||
    value === ".." ||
    value !== value.trim() ||
    [...value].some((char) => char === "/" || char === "\\" || (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f");
  if (bad) throw OmzError.field("drive_invalid_name", field, "Use 1 to 255 characters without slashes or control characters.");
  return value;
}

/** Exactly one of `person_id` and `group_id`; otherwise 400 `invalid_body` naming both fields. */
export function oneTarget(body: { person_id?: string | null; group_id?: string | null }): { kind: PrincipalKind; id: string } {
  const person = body.person_id ?? null;
  const group = body.group_id ?? null;
  if ((person === null) === (group === null)) {
    const message = "Give exactly one of person_id and group_id.";
    throw OmzError.invalid("invalid_body", message, { person_id: message, group_id: message });
  }
  return person !== null ? { kind: "person", id: person } : { kind: "group", id: group as string };
}

/** The quota state the contract names, from used and total bytes. */
export function quotaState(used: number, total: number | null): QuotaState {
  if (total === null || total <= 0) return "normal";
  const share = used / total;
  if (share >= 1) return "exceeded";
  if (share > 0.9) return "critical";
  if (share > 0.75) return "nearing";
  return "normal";
}

// ---- errors (contract/drive.md, Error codes) ----

export const errors = {
  notInstalled: (): OmzError =>
    OmzError.domain(404, "drive_not_installed", "Drive is not installed", "An admin installs it from Drive, or with `omzero drive admin install`."),
  notReady: (message = "Drive is starting"): OmzError =>
    OmzError.domain(409, "drive_not_ready", message, "Try again in a minute."),
  off: (): OmzError => OmzError.domain(409, "drive_off", "Drive is turned off", "An admin turns it on from Drive, or with `omzero drive admin enable`."),
  busy: (): OmzError =>
    OmzError.domain(409, "drive_busy", "Drive is busy with an install, removal or purge", "Try again when it is done."),
  engine: (message = "the file engine failed"): OmzError =>
    OmzError.domain(502, "drive_engine", message, "Try again; the server log has the cause."),
  unavailable: (): OmzError =>
    OmzError.domain(503, "drive_unavailable", "the file engine does not answer", "Try again in a minute."),
  quota: (): OmzError =>
    OmzError.domain(507, "drive_quota", "not enough space left in this drive", "Delete files or empty the trash, or ask an admin for more space."),
  denied: (message = "you cannot change this item"): OmzError =>
    OmzError.domain(403, "drive_denied", message, "Ask its owner for edit access."),
  /** The person may read the file, but their share of it carries no versions (made before shares included them). */
  historyDenied: (): OmzError =>
    OmzError.domain(403, "drive_denied", "your access to this file does not include its versions", "Ask the person who shared it to change your access once (Can view or Can edit); shares made now include the versions."),
  nameTaken: (name: string): OmzError =>
    OmzError.domain(409, "already_exists", `${name} already exists here`, "Pick another name, or replace the file."),
  crossDriveMove: (): OmzError =>
    OmzError.domain(409, "drive_cross_drive_move", "items cannot move between drives", "Copy it to the other drive, then delete it here."),
  personalDrive: (): OmzError =>
    OmzError.domain(409, "drive_personal_drive", "this works on shared drives only", "Pick a shared drive."),
  lastManager: (): OmzError =>
    OmzError.domain(409, "drive_last_manager", "a shared drive needs at least one manager", "Make someone else a manager first."),
  uploadOffset: (offset: number): OmzError =>
    OmzError.domain(409, "drive_upload_offset", `the upload is at byte ${offset}`, `Send the chunk that starts at ${offset}.`),
  linkExpired: (): OmzError =>
    OmzError.domain(410, "drive_link_expired", "this link expired or was removed", "Ask for a new link."),
  passwordRequired: (): OmzError =>
    OmzError.domain(401, "drive_password_required", "this link needs its password", "Enter the password you were given."),
  tooLarge: (limit: number): OmzError =>
    OmzError.domain(413, "drive_too_large", `at most ${limit} bytes in one request`, "Use an upload session (drive.uploads_create)."),
  changed: (): OmzError =>
    OmzError.domain(412, "drive_changed", "the file changed since you opened it", "Open it again, or save your copy under another name."),
  notText: (): OmzError =>
    OmzError.domain(415, "drive_not_text", "this file is not text", "Download it with drive.files_link instead."),
  receiverInvalid: (message = "this person cannot receive the files"): OmzError =>
    OmzError.field("drive_receiver_invalid", "receiver", message),
  handoverFailed: (): OmzError =>
    OmzError.domain(502, "drive_handover_failed", "the files could not be handed over", "Nothing was deleted. Try again; the server log has the cause."),
  confirm: (): OmzError =>
    OmzError.domain(400, "drive_confirm", "type drive to confirm", "Send {\"confirm\": \"drive\"}."),
  backupSpace: (): OmzError =>
    OmzError.domain(507, "drive_backup_space", "not enough free disk for a backup", "Free disk space under the data directory."),
  notFound: (what: string): OmzError => OmzError.notFound(what),
};
