// Public API of the Docs editor. Import only from docs page chunks: Tiptap loads lazily on mount.
export { DocEditor, preloadDocEditor } from "./DocEditor";
export { DocStatic } from "./DocStatic";
// History compare and the embed allow-list load on first use (never first paint).
export { DocDiff } from "./diff/lazy";
export type { DocDiffProps } from "./diff/DocDiff";
export type { DiffSummary } from "./diff/diff";
export const loadDiff = () => import("./diff/diff");
export const loadEmbeds = () => import("./embeds");
export type {
  ChildPage,
  DocEditorApi,
  DocEditorProps,
  DocHighlight,
  DocServices,
  DocStaticProps,
  DocUser,
  EntityHit,
  FileRef,
  InlineAnchor,
  InlineThread,
  CommentSelection,
  InsertOptions,
  LinkPreview,
  OutlineItem,
  PageHit,
  PageWidth,
  PersonHit,
  ResolvedPage,
  SelectionInfo,
  UploadResult,
} from "./types";
export { yElementToJSON, yFragmentToJSON } from "../schema/yjson";
// Comment anchors → DocStatic highlights: import `inlineHighlights` from "./highlights" beside the provider (Yjs).
