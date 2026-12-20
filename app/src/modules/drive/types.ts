// The wire shapes of contract/drive.md as the app reads them. Keys stay snake_case, as the API sends them.
// They mirror server/src/modules/drive/model.ts; the app keeps its own copy because it never imports server code.

export type QuotaState = "normal" | "nearing" | "critical" | "exceeded";
export type DriveKind = "personal" | "shared";
export type ItemKind = "file" | "folder";
/** A person's role on a shared drive (manager on their own personal drive). */
export type MemberRole = "viewer" | "editor" | "manager";
/** The role a share gives on one file or folder. */
export type ShareRole = "viewer" | "editor";
/** A public link: see, change, or only add files (folders). */
export type LinkRole = "view" | "edit" | "upload";
export type PrincipalKind = "person" | "group";
export type Phase = "absent" | "installing" | "installed" | "failed";

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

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

export interface DriveFolderPage extends Page<DriveItem> {
  folder: DriveItem;
  /** From the drive root to `folder`, both included. */
  crumbs: DriveCrumb[];
}

export interface DrivePrincipal {
  kind: PrincipalKind;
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
  author_id: string | null;
  author_name: string;
  body: string;
  created_at: string;
  edited_at: string | null;
}

export interface DriveHandover {
  id: string;
  /** `pending`: waiting for an admin to hand over or discard; `open`: in the receiver's drive. */
  status: "pending" | "open" | "removed";
  leaver_id: string;
  leaver_name: string;
  leaver_email: string | null;
  receiver_id: string | null;
  receiver_name: string | null;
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
  token: string | null;
}

export interface DriveSyncInfo {
  url: string | null;
  ready: boolean;
  needs_domain: boolean;
  username: string | null;
}

export interface DriveStorage {
  storage_class: string | null;
  size_gib: number;
  used: number | null;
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
  people: number;
  default_quota: number | null;
}

export interface DriveSettings {
  default_quota: number | null;
  storage_class: string | null;
  size_gib: number;
  /** Where Drive's backups go on the server; `null`: the server's backups folder. */
  backup_dir: string | null;
}

export interface DrivePublicItem {
  name: string;
  kind: ItemKind;
  size: number;
  mime_type: string | null;
  modified_at: string | null;
  path: string;
}

export interface DrivePublicLink {
  name: string;
  kind: ItemKind;
  role: LinkRole;
  expires_at: string | null;
  items: DrivePublicItem[];
}

/** What `drive.events` sends as the data of a `change` event. */
export interface DriveChange {
  kind: "items" | "shares" | "drives" | "comments" | "trash";
  drive_id: string | null;
  item_id: string | null;
}

// ---- request bodies ----

export interface NewDrive {
  name: string;
  description?: string | null;
  quota?: number | null;
}

export interface DrivePatch {
  name?: string;
  description?: string | null;
  quota?: number | null;
}

/** Exactly one of `person_id` and `group_id`. */
export interface TargetInput {
  person_id?: string;
  group_id?: string;
}

export interface NewShare extends TargetInput {
  role: ShareRole;
  expires_at?: string | null;
}

export interface NewMember extends TargetInput {
  role: MemberRole;
  expires_at?: string | null;
}

export interface NewLink {
  role: LinkRole;
  password?: string | null;
  expires_at?: string | null;
  name?: string | null;
}

export interface LinkPatch {
  role?: LinkRole;
  password?: string | null;
  expires_at?: string | null;
  name?: string | null;
}

export interface NewUpload {
  drive_id?: string;
  parent_id?: string;
  name: string;
  size: number;
  replace?: boolean;
}
