// The editor's public API (docs-app codes against it; see threads/docs-editor.md "Editor API").
import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { PageWidth } from "../schema/types";

export type { PageWidth };

export interface DocUser {
  id: string;
  name: string;
  email: string;
  /** `#rrggbb`: caret, selection and presence colour. */
  color: string;
  avatar?: string;
}

export interface UploadResult {
  attachmentId: string;
  blobId: string;
  url: string;
  name: string;
  size: number;
  mime: string;
}

export interface LinkPreview {
  title?: string;
  description?: string;
  image?: string;
  imageWidth?: number;
  imageHeight?: number;
  site?: string;
  favicon?: string;
  /** Canonical URL when it differs from the one asked for. */
  url?: string;
}

export interface PageHit {
  id: string;
  title: string;
  space: string;
  icon?: string | null;
}

export interface PersonHit {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  /** false: not an active member (a mention of them notifies nobody). */
  active?: boolean;
}

/** null: the page doesn't exist for this viewer (deleted, or the server answers 404); a rejection is a load failure. */
export type ResolvedPage = { title: string; space: string; icon?: string | null } | { noAccess: true } | null;

export interface ChildPage {
  id: string;
  title: string;
  icon?: string | null;
  children?: ChildPage[];
}

export interface EntityHit {
  kind: string;
  id: string;
  title: string;
  subtitle?: string;
}

export interface FileRef {
  attachmentId?: string | null;
  blobId?: string | null;
  src?: string | null;
}

/** App services injected by docs-app. The editor never imports app data code; a missing optional service hides its feature. */
export interface DocServices {
  upload(file: File, onProgress?: (fraction: number) => void): Promise<UploadResult>;
  unfurl(url: string): Promise<LinkPreview | null>;
  searchPages(q: string): Promise<PageHit[]>;
  searchPeople(q: string): Promise<PersonHit[]>;
  /** The people picked lately in any people picker on this device, newest first: the `@` menu offers them before a
   * name is typed. Without it the editor keeps its own recent list. */
  recentPeople?(): PersonHit[];
  /** A person was mentioned: they join the recent people every picker offers. */
  rememberPerson?(p: PersonHit): void;
  resolvePage(id: string): Promise<ResolvedPage>;
  openPage(id: string, anchor?: string, opts?: { newTab?: boolean }): void;
  openLink(url: string): void;
  linkToBlock(blockId: string): string;
  /** URL to render or download an image/file: page-checked attachments route, or the image proxy for external `src`.
   * Synchronous; a URL on this server or null (never the external URL itself). */
  fileUrl?(ref: FileRef, opts?: { download?: boolean }): string | null;
  /** Tells views to call `fileUrl` again (new proxy signatures arrived). Returns the unsubscribe function. */
  subscribeFiles?(fn: () => void): () => void;
  requestAccess?(pageId: string): void;
  getPage?(pageId: string): Promise<{ title: string; doc: unknown } | { noAccess: true } | null>;
  /** Tells views that page `pageId` changed (content or title): open page links, includes and child pages
   * refetch it and update in place. Returns the unsubscribe function. */
  subscribePage?(pageId: string, fn: () => void): () => void;
  childPages?(pageId: string, depth: number): Promise<ChildPage[]>;
  searchEntities?(q: string): Promise<EntityHit[]>;
  resolveEntity?(kind: string, id: string): Promise<{ title: string; subtitle?: string } | null>;
  openEntity?(kind: string, id: string): void;
}

/** Stored as-is in `comments.anchor` (API.md §8). Drawn where its positions still start in block `blockId` (without
 * one: still cover the quote), else at the quote in that block nearest `offset`, else at its only occurrence. */
export interface InlineAnchor {
  /** `Y.relativePositionToJSON(...)` against fragment `default`; null only for imported comments. */
  start: unknown;
  end: unknown;
  /** The selected text, at most 2000 chars and 6 KiB (a quote at the cap is matched as a prefix). */
  quote?: string | null;
  /** blockId of the textblock holding the start: survives Turn into, Move and Delete + Undo. Omitted, never null,
   * when the editor has none (null is read as omitted, as for `offset` and `quote`). */
  blockId?: string | null;
  /** The start's offset in that block (characters, inline nodes count 1); without it, the first occurrence. */
  offset?: number | null;
}

export interface InlineThread {
  id: string;
  anchor: InlineAnchor;
  resolved: boolean;
}

/** Handed to the host when someone asks to comment on a selection (bubble "Comment" or Mod-Alt-M). */
export interface CommentSelection {
  /** Positions, quote (clipped to the caps), blockId + offset of the start: store as `comments.anchor`. */
  anchor: InlineAnchor & { quote: string };
  text: string;
  /** Viewport rect of the selection, for placing the composer. */
  rect: DOMRect;
  /** blockIds the selection touches (outermost first). */
  blockIds: string[];
}

export interface OutlineItem {
  /** The heading's blockId (deep link `#h-<id>`). */
  id: string;
  level: number;
  text: string;
}

export interface SelectionInfo {
  text: string;
  empty: boolean;
  blockIds: string[];
  from: number;
  to: number;
}

export interface InsertOptions {
  format?: "markdown" | "json" | "text";
  at?: "cursor" | "end";
}

export interface DocEditorApi {
  getOutline(): OutlineItem[];
  /** Scrolls to a block (or heading) by blockId; `flash` briefly marks it. False when it is not in the doc. */
  scrollToBlock(id: string, opts?: { heading?: boolean; flash?: boolean }): boolean;
  /** The selection's anchor, as `CommentSelection.anchor` (works read-only: commenters have no write access). */
  addInlineCommentAnchor(): (InlineAnchor & { quote: string }) | null;
  insertContent(content: string | object, opts?: InsertOptions): boolean;
  getSelection(): SelectionInfo | null;
  focus(): void;
  blockIdAt(pos?: number): string | null;
  openFind(): void;
  openShortcuts(): void;
  wordCount(): { words: number; characters: number };
  /** Uploads (pasted, dropped or picked) not in the page yet, uploading or failed: leaving now loses them. */
  pendingUploads(): number;
  /** Scrolls a peer's caret (awareness clientID) into view; false when it has no caret in this doc. */
  jumpTo(client: number): boolean;
  /** Keeps a peer's caret in view as it moves (null stops); stops itself when this person types or clicks in the
   * editor, presses Esc, or the peer leaves. Every start and stop reaches `onFollowChange`. */
  follow(client: number | null): void;
  /** The comment composer is open (true: the selection is published as being commented on) or closed. The editor
   * sets it when it sends `onCommentSelection`; the host clears it when the composer closes. */
  setCommenting(on: boolean): void;
}

/** What the editor met that this version cannot build. `nodes`/`marks` empty = known names in a shape the schema
 * does not allow. The host words the notice (reload to update, or "cannot be shown" with a repair action). */
export interface SchemaMismatchInfo {
  nodes: string[];
  marks: string[];
  /** Unknown nodes + unknown mark runs. */
  count: number;
}

export interface DocEditorProps {
  /** docs-app owns the doc: y-indexeddb and the socket provider are attached by docs-app. */
  ydoc: Y.Doc;
  awareness: Awareness;
  /** XmlFragment name; default "default". */
  field?: string;
  /** The open page (include recursion guard, childPages default, block links). */
  pageId: string;
  readOnly: boolean;
  /** False while the tab is hidden: no awareness, timers or lazy loads until it is shown again. */
  visible: boolean;
  /** True once the Y.Doc holds the page (IndexedDB had it, or the provider's first sync finished). */
  synced: boolean;
  user: DocUser;
  width: PageWidth;
  /** content_json, painted statically until the editor takes over (no layout shift). */
  initial?: unknown;
  /** True when the page was read again with a newer content_rev after the doc synced.
   * `initial` is then behind the room, and the static copy shows the Y.Doc's content. */
  initialStale?: boolean;
  /** Set: the host paints the static copy itself, in its own `.os-doc-host`, so it never remounts.
   * The editor renders neither, and says here what to paint (null once the live editor is on screen).
   * The host gives `toolbarSlot`. */
  onStatic?(paint: StaticPaint | null): void;
  services: DocServices;
  comments?: InlineThread[];
  activeThread?: string | null;
  /** Which `comments` are found in the text (resolved ones too, drawn or not): once the editor has resolved them,
   * then only when a set changes (at most once a frame). */
  onAnchorsResolved?(result: AnchorsResolved): void;
  placeholder?: string;
  onReady?(api: DocEditorApi): void;
  onSelection?(s: SelectionInfo | null): void;
  onCommentClick?(threadId: string): void;
  /** The peer being followed (awareness clientID), or null when following stops. */
  onFollowChange?(client: number | null): void;
  /** Shows "Comment" in the selection menu and binds Mod-Alt-M (also when read-only, for comment-level callers). */
  onCommentSelection?(sel: CommentSelection): void;
  /** Fires when headings change (debounced). */
  onOutline?(items: OutlineItem[]): void;
  /** Element for the fixed toolbar (in the host's page header, height reserved by the host). Without it, the
   * editor reserves its own sticky row above the content; `toolbar={false}` hides the toolbar. */
  toolbarSlot?: HTMLElement | null;
  toolbar?: boolean;
  /** The shared content does not fit this client's schema: the editor stops writing and shows the page statically
   * (live, unknown content as a placeholder). `info` names what it does not know; again when that changes. */
  onSchemaMismatch?(error: Error, info: SchemaMismatchInfo): void;
  /** The content fits again (the unknown content is gone): the editor is live again, with fresh undo history. */
  onSchemaRecovered?(): void;
  /** The number of uploads not in the page yet (uploading or failed), on every change; 0 when all have landed.
   * Only this tab holds them (co-editors never see them): the host decides whether to warn before leaving. */
  onUploadsPending?(count: number): void;
}

export interface DocStaticProps {
  /** ProseMirror JSON (pages.content_json). */
  doc: unknown;
  /** The signed-in person's id: what this computer keeps for painting (reserved heights) is theirs alone. Without
   * it nothing is read or kept. */
  person?: string;
  width: PageWidth;
  services?: Partial<DocServices>;
  pageId?: string;
  className?: string;
  /** Inline comment highlights (from `inlineHighlights`), drawn like the editor's anchors. */
  highlights?: DocHighlight[];
  /** As the editor: a resolved thread is drawn only while active. */
  activeThread?: string | null;
  onHighlightClick?(threadId: string): void;
  /** The inline thread ids passed to `inlineHighlights`: placed = has an entry in `highlights`, orphaned = the rest. */
  threads?: readonly string[];
  /** As DocEditor's, for `threads`. */
  onAnchorsResolved?(result: AnchorsResolved): void;
}

/** What the static copy paints while the editor is not on screen (DocEditor `onStatic`). */
export type StaticPaint = Pick<DocStaticProps, "doc" | "highlights" | "threads" | "activeThread" | "onHighlightClick" | "onAnchorsResolved">;

/** Thread ids whose anchor is found in the text, and those that are not (shown apart by the host). */
export interface AnchorsResolved {
  placed: string[];
  orphaned: string[];
}

/** One thread's range inside one textblock, in text positions (each character and each inline node counts 1). */
export interface DocHighlight {
  blockId: string;
  from: number;
  to: number;
  threadId: string;
  resolved?: boolean;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
