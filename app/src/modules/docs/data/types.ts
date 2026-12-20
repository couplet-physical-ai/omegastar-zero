// The shapes of /api/v1/docs, exactly as API.md (docs-server) gives them. Ids are UUIDv7 strings, `ts` RFC 3339.
// Paged lists are {items, next_cursor}. Field names stay snake_case as on the wire.

export type Level = "view" | "comment" | "edit" | "admin";
export const LEVELS: readonly Level[] = ["view", "comment", "edit", "admin"];
export const atLeast = (have: Level | null | undefined, want: Level) => !!have && LEVELS.indexOf(have) >= LEVELS.indexOf(want);

export type Width = "narrow" | "wide" | "full";
export type SpaceKind = "team" | "personal" | "archive";
export type PageStatus = "current" | "archived";

export interface ListOut<T> {
  items: T[];
  next_cursor: string | null;
}

export interface PersonRef {
  id: string;
  email: string;
  name: string;
  avatar_url?: string | null;
}

export interface AgentRef {
  id: string;
  name: string;
}

export interface SpaceRef {
  id: string;
  key: string;
  name: string;
  icon: string | null;
}

export interface PageRef {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
}

export interface Me {
  person: (PersonRef & { department?: string | null; team?: string | null; title?: string | null }) | null;
  agent?: AgentRef | null;
  principals: string[];
  super_admin: boolean;
  personal_space: SpaceRef | null;
  default_space_key: string | null;
  /** This server counts only stars; the other two are the in-memory server's. */
  counts: { starred: number; unread_notifications?: number; spaces?: number };
  /** The schema the server validates writes against; newer than this bundle's = read-only until reload. */
  schema_version?: number;
  /** The server's limits (absent: none known, so nothing is checked before asking). */
  limits?: DocsLimits;
}

export interface DocsLimits {
  /** Pages deeper than this can't be made (422 docs_tree_too_deep): a top-level page is at depth 1. */
  max_depth?: number;
}

export interface DocSpace {
  id: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  kind: SpaceKind;
  home_page_id: string | null;
  owner?: PersonRef | null;
  created_by?: PersonRef | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  /** null: no space-level access (you see it through some of its pages: `partial`). */
  my_level: Level | null;
  partial: boolean;
  page_count: number;
  starred: boolean;
  watching: boolean;
  home_page?: PageSummary | null;
}

export interface NewSpace {
  id?: string;
  key?: string;
  name: string;
  description?: string;
  icon?: string | null;
  kind?: "team" | "personal";
  grants?: GrantIn[];
}

export interface SpacePatch {
  name?: string;
  description?: string;
  icon?: string;
  home_page_id?: string;
  archived?: boolean;
}

/** One row of GET /spaces/{key}/tree (the whole tree in one answer). */
export interface TreeNode {
  id: string;
  /** Nearest ancestor you can view (null: top level). */
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  child_count: number;
  /** This page has its own access list. */
  restricted: boolean;
  /** Its real parent is hidden from you; shown under parent_id. */
  detached?: boolean;
  status?: PageStatus;
}

export interface SpaceTree {
  space: SpaceRef & { home_page_id: string | null; my_level: Level | null };
  tree_rev: number;
  nodes: TreeNode[];
}

/** GET /spaces/{key}/tree as the server sends it: the rows are `items`, one page with `next_cursor: null`. */
export interface WireTree {
  space: SpaceTree["space"];
  tree_rev: number;
  items: TreeNode[];
  next_cursor: string | null;
  truncated?: boolean;
}

export interface Heading {
  block_id: string;
  level: number;
  text: string;
}

export interface Reaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export interface PageSummary {
  id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  status: PageStatus;
  restricted: boolean;
  child_count: number;
  edited_at: string;
  updated_by: PersonRef | null;
  updated_by_agent?: AgentRef | null;
  excerpt?: string | null;
  space_name?: string;
  /** A non-admin's move or restore kept the page's old access instead of the new parent's. */
  access_pinned?: boolean;
}

export type ContentFormat = "json" | "markdown" | "html" | "text" | "none";

export interface Page extends PageSummary {
  /** Which Yjs document the page holds (a uuid; a copy is a new one, a restore or import keeps it). */
  doc_epoch?: string;
  /** Over the server's read limits: versions, restore, copy and templates from it are refused (409 docs_page_cut). */
  cut?: boolean;
  space: SpaceRef;
  ancestors: PageRef[];
  cover: { url: string; position: number } | null;
  width: Width;
  verified: { at: string; by: PersonRef } | null;
  owner: PersonRef | null;
  created_by: PersonRef | null;
  created_by_agent?: AgentRef | null;
  created_at: string;
  updated_at: string;
  content_rev: number;
  version: number;
  /** In GET /pages/{id} since 0.3.0 (older servers leave it out); the label writes answer with it too. */
  labels?: string[];
  reactions: Reaction[];
  outline: Heading[];
  inherited_restriction: PageRef | null;
  deleted_at: string | null;
  imported_from: Record<string, unknown> | null;
  my_level: Level;
  starred: boolean;
  watching: boolean;
  view_count: number;
  viewer_count: number;
  format: ContentFormat;
  content: unknown;
  schema_version: number;
  images?: Record<string, string>;
  /** Elements the server kept but couldn't read (unknown to its schema); 0 when the page is clean. */
  damaged_elements?: number;
}

export interface NewPage {
  id?: string;
  space_key: string;
  parent_id?: string | null;
  after_id?: string | null;
  before_id?: string | null;
  title?: string;
  icon?: string | null;
  width?: Width;
  template_id?: string;
  content?: unknown;
  format?: "json" | "markdown" | "html";
}

export interface PagePatch {
  title?: string;
  /** "" clears. */
  icon?: string;
  cover?: { attachment_id: string; position: number } | null;
  width?: Width;
  verified?: boolean;
  owner_id?: string;
  status?: PageStatus;
}

export interface MoveIn {
  space_key?: string;
  parent_id: string | null;
  after_id?: string;
  before_id?: string;
  /** A page admin's go-ahead for a move that lets more people see the page (else 403/409 docs_move_widens). */
  widen?: boolean;
}

/** A move's dry run (nothing written): whether it widens, whether you may (page admin), and by how many people. */
export interface MoveWidens {
  widens?: boolean;
  can_widen?: boolean;
  /** People who would newly see the page: only for page admins. */
  more?: number;
}

export interface CopyIn {
  space_key?: string;
  parent_id?: string | null;
  after_id?: string;
  before_id?: string;
  title?: string;
  include_children?: boolean;
  include_attachments?: boolean;
  include_labels?: boolean;
  /** A page admin's yes to a copy that lets more people read it (else 409 docs_copy_widens). */
  widen?: boolean;
}

export interface Descendant {
  id: string;
  title: string;
  icon: string | null;
  children?: Descendant[];
}

export type VersionKind = "auto" | "named" | "restore" | "import" | "agent";

export interface Version {
  number: number;
  kind: VersionKind;
  label: string | null;
  title: string;
  author: PersonRef | null;
  agent: AgentRef | null;
  contributors: PersonRef[];
  restored_from: number | null;
  content_rev: number;
  created_at: string;
}

export interface VersionFull extends Version {
  format: ContentFormat;
  content: unknown;
}

export interface BlockChange {
  kind: "added" | "removed" | "changed" | "moved";
  block_id: string;
  before?: unknown;
  after?: unknown;
  text?: ["=" | "+" | "-", string][];
}

export interface VersionDiff {
  from: number;
  to: number | "head";
  changes: BlockChange[];
  title_changed: boolean;
  /** The page was over the read limits: only its readable part was compared. */
  cut?: boolean;
}

/** An inline thread's anchor, as the editor made it and stored verbatim (API.md §8: no other keys). */
export interface Anchor {
  start: unknown;
  end: unknown;
  quote: string;
  blockId?: string;
  offset?: number;
}

export interface Comment {
  id: string;
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  kind: "page" | "inline";
  body: unknown;
  body_text: string;
  anchor: Anchor | null;
  resolved: { at: string; by: PersonRef } | null;
  author: PersonRef | null;
  agent: AgentRef | null;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  reactions: Reaction[];
  replies?: Comment[];
  reply_count?: number;
}

export interface NewComment {
  id?: string;
  kind: "page" | "inline";
  body?: unknown;
  markdown?: string;
  parent_id?: string;
  anchor?: Anchor;
}

export interface Attachment {
  id: string;
  page_id: string;
  blob_id: string;
  filename: string;
  mime: string;
  size: number;
  /** Hex SHA-256 of the bytes (dedupes re-uploads and imports). */
  sha256?: string;
  width?: number | null;
  height?: number | null;
  created_by: PersonRef | null;
  agent?: AgentRef | null;
  created_at: string;
  url: string;
}

/** API.md §1 (2026-11-14): people, departments, teams and groups by id (`person:<uuid>`, `group:<uuid>`, ...). */
export type PrincipalKind = "everyone" | "department" | "team" | "group" | "role" | "person" | "agent";

export interface Grant {
  principal: string;
  kind: PrincipalKind;
  value?: string | null;
  label: string;
  level: Level;
  person?: PersonRef | null;
  agent?: AgentRef | null;
  member_count?: number | null;
  /** A department, team or group gone from the directory: kept on the list, confers nothing (shown to admins). */
  gone?: boolean | null;
}

export interface GrantIn {
  principal: string;
  level: Level;
}

export interface PageAccess {
  restricted: boolean;
  inherits_from: { kind: "space" | "page"; page: PageRef | null; space: SpaceRef };
  grants: Grant[];
  space_admins: Grant[];
  my_level: Level;
  can_manage: boolean;
  /** The version of this list; PUT sends it back as `if_match` (stale → 409 docs_access_stale). */
  etag?: string;
}

export interface SpaceAccess {
  grants: Grant[];
  my_level: Level | null;
  can_manage: boolean;
  etag?: string;
}

/** Where a granted request lands by default: the page's own list, the restricted ancestor it inherits, or the space. */
export interface GrantScope {
  kind: "page" | "ancestor" | "space";
  page?: PageRef | null;
  space: SpaceRef;
}

export interface AccessRequest {
  id: string;
  page: PageRef | null;
  space: SpaceRef;
  person: PersonRef;
  level: Level;
  message: string | null;
  status: string;
  created_at: string;
  grant_scope?: GrantScope;
}

export interface Principal {
  principal: string;
  kind: PrincipalKind;
  /** The person's or unit's id (API.md §1, 2026-11-14); older servers send `value` (an email or name) instead. */
  id?: string | null;
  gone?: boolean | null;
  value?: string | null;
  label: string;
  sublabel?: string | null;
  avatar_url?: string | null;
  member_count?: number | null;
}

/** A content write's answer (API.md §15, 14:50Z): `stored` true on a 200; false on a 202 (live in the room, not
 *  stored yet; `content_rev` null): a success, saving until the page's content_rev moves; never resent. */
export interface WriteStored {
  stored?: boolean;
}

/** POST /pages/{id}/ops (§6): `applied` is how many ops applied, an integer; whether it is stored is `stored`. */
export interface OpsAnswer extends WriteStored {
  applied: number;
  content_rev: number | null;
}

/** GET /api/v1/people/{id} (the fields Docs reads). */
export interface PersonById {
  id: string;
  email: string;
  name: string;
  active: boolean;
}

/** Stored, or still being saved: only `stored: false` says the latter (an older server says nothing: stored). */
export const writeStored = (a: WriteStored | null | undefined) => a?.stored !== false;

export interface StarredItem {
  kind: "page" | "space";
  page: PageSummary | null;
  space: DocSpace | null;
  starred_at: string;
}

export interface Visit extends PageSummary {
  visited_at: string;
}

export interface TrashItem extends PageSummary {
  deleted_at: string;
  deleted_by: PersonRef | null;
  descendants: number;
}

export interface Template {
  id: string;
  space: SpaceRef | null;
  slug: string | null;
  name: string;
  description: string;
  icon: string | null;
  category: string;
  created_by: PersonRef | null;
  updated_at: string;
  content?: unknown;
}

export interface SearchHit {
  page: PageSummary & { space_name: string };
  score: number;
  title_highlights: [number, number][];
  snippet: { text: string; highlights: [number, number][] } | null;
  /** Meaning only re-ranks word and typo matches (API.md §12): never "semantic". */
  matched: "title" | "body";
  /** The page's author (§12, docs-routes wave B). */
  author?: PersonRef | null;
}

/** GET /search: `partial` when more viewable pages matched than one search ranks (5,000 word, 500 typo matches). */
export type SearchResults = ListOut<SearchHit> & { partial?: boolean };

export interface SearchQuery {
  q: string;
  space?: string;
  label?: string;
  author?: string;
  updated_after?: string;
  in?: "all" | "title" | "body";
  limit?: number;
  cursor?: string;
}

export interface QuickHit {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
  space_name: string;
  parent_title: string | null;
  edited_at: string;
}

export type NotificationKind = "mention" | "comment" | "reply" | "watch_update" | "share" | "access_request" | "access_granted";

export interface DocNotification {
  id: string;
  kind: NotificationKind;
  page: PageRef | null;
  space: SpaceRef | null;
  comment_id: string | null;
  thread_id: string | null;
  actor: PersonRef | null;
  agent: AgentRef | null;
  excerpt: string | null;
  data: Record<string, unknown>;
  created_at: string;
  read_at: string | null;
}

export interface NotificationList extends ListOut<DocNotification> {
  unread_count: number;
}

/** GET /labels (by name, `q` = a name prefix): `count` stops at 100, `count_capped` says there are more. */
export interface Label {
  name: string;
  count: number;
  count_capped?: boolean;
}

/** A label's page count as shown: "100+" once the server stopped counting. */
export const labelCount = (l: Label) => (l.count_capped ? `${l.count}+` : l.count.toLocaleString("en-US"));

/** One server event (SSE `docs` frames; `ready` and `resync` arrive as types of their own). Ids only. */
export interface DocsEvent {
  type: "tree" | "page" | "comment" | "notification" | "space" | "access" | "ready" | "resync" | string;
  op?: string;
  space_id?: string;
  space_key?: string;
  page_id?: string;
  comment_id?: string;
  thread_id?: string;
  notification_id?: string;
  unread_count?: number;
  my_level?: Level | null;
  content_rev?: number;
  tree_rev?: number;
}

/** GET /unfurl. This server sends no subtitle, image, favicon or page; they stay optional. */
export interface LinkPreview {
  url: string;
  canonical_url: string;
  provider: "web" | "omegastar_doc" | "omegastar";
  provider_label: string;
  kind: string;
  title: string | null;
  subtitle?: string | null;
  summary: string | null;
  image?: string | null;
  favicon_url?: string | null;
  image_width?: number | null;
  image_height?: number | null;
  site_name: string | null;
  fetched_at: string;
  restricted: boolean;
  page?: PageRef | null;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
