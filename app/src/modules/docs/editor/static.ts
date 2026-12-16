// Light entry for first paint: DocStatic only (no Tiptap, ProseMirror view code or Yjs). DocDiff, the editor and the
// highlight mapper come from `./index`. The live editor renders the same DOM and CSS, so it takes over without shift.
export { DocStatic } from "./DocStatic";
export type { DocHighlight, DocServices, DocStaticProps, PageWidth } from "./types";
