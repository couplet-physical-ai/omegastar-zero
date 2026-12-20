// The editor as Docs' shell uses it: docs-editor's public API (src/docs/editor), loaded lazily. `loadStatic()` is
// the light first-paint entry (no Tiptap, no Yjs); `loadEditor()` the live editor's entry.

import type { ComponentType } from "react";
export type {
  AnchorsResolved, ChildPage, CommentSelection, DocEditorApi, DocEditorProps, DocServices, DocStaticProps, DocUser, EntityHit, FileRef, InlineAnchor, InlineThread,
  InsertOptions, LinkPreview, OutlineItem, PageHit, PageWidth as Width, PersonHit, ResolvedPage, SchemaMismatchInfo, SelectionInfo, StaticPaint, UploadResult,
} from "../editor/types";
import type { DocEditorProps, DocStaticProps } from "../editor/types";

export type { DocDiffProps } from "../editor/diff/DocDiff";
import type { DocDiffProps } from "../editor/diff/DocDiff";

export interface StaticModule {
  DocStatic: ComponentType<DocStaticProps>;
  /** Version compare (blocks paired by blockId, word diff); History falls back to the server's diff without it. */
  /** From the editor index (`loadEditor()`); the static entry stops re-exporting it. */
  DocDiff?: ComponentType<DocDiffProps>;
}

export interface EditorModule extends StaticModule {
  DocEditor: ComponentType<DocEditorProps>;
  preloadDocEditor?(): Promise<unknown> | void;
}

let loading: Promise<EditorModule> | null = null;
let loadingStatic: Promise<StaticModule> | null = null;

/** The live editor's entry (its own chunk; Tiptap itself loads behind it on mount), loaded once. */
export function loadEditor(): Promise<EditorModule> {
  loading ??= import("../editor/index").then((m) => m as unknown as EditorModule);
  loading.catch(() => (loading = null));
  return loading;
}

/** The static renderer alone (hover previews, history, the first paint before the editor's entry is in). */
export function loadStatic(): Promise<StaticModule> {
  loadingStatic ??= import("../editor/static").then((m) => m as unknown as StaticModule);
  loadingStatic.catch(() => (loadingStatic = null));
  return loadingStatic;
}

/** Warm the editor (idle, edit access): its entry and the Tiptap chunk behind it. */
export function preloadEditor() {
  void loadEditor().then((m) => m.preloadDocEditor?.(), () => {});
}

/** The person asked for less data (Save-Data): skip speculative code fetches. */
export const saveData = (): boolean => !!(globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
