// ProseMirror JSON types for Omega Star docs. schema.json is canonical; schema.test.ts keeps these in step.

export type ColorToken = "gray" | "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink";
export type StatusTone = "neutral" | "info" | "success" | "warning" | "error" | "discovery";
export type PanelKind = "info" | "note" | "tip" | "warning" | "error" | "success";
export type EmbedProvider = "youtube" | "loom" | "gdrive" | "gdocs" | "gsheets" | "gslides" | "figma" | "canvas";
export type TextAlign = "left" | "center" | "right" | "justify";
export type ImageAlign = "center" | "left" | "right" | "wrapLeft" | "wrapRight" | "wide" | "full";
export type TableLayout = "default" | "wide" | "full";
export type PageWidth = "narrow" | "wide" | "full";

export interface BlockIdAttrs {
  blockId: string | null;
}

export interface MarkAttrsMap {
  link: { href: string | null };
  bold: Record<string, never>;
  italic: Record<string, never>;
  underline: Record<string, never>;
  strike: Record<string, never>;
  code: Record<string, never>;
  textColor: { color: ColorToken };
  highlight: { color: ColorToken };
  subscript: Record<string, never>;
  superscript: Record<string, never>;
}

export type MarkName = keyof MarkAttrsMap;

export type MarkJSON = {
  [K in MarkName]: { type: K; attrs?: Partial<MarkAttrsMap[K]> };
}[MarkName];

interface CellAttrs {
  colspan: number;
  rowspan: number;
  colwidth: number[] | null;
  background: ColorToken | null;
}

export interface NodeAttrsMap {
  doc: Record<string, never>;
  paragraph: BlockIdAttrs & { textAlign: TextAlign | null; indent: number };
  heading: BlockIdAttrs & { level: 1 | 2 | 3 | 4 | 5 | 6; textAlign: TextAlign | null; indent: number };
  bulletList: BlockIdAttrs;
  orderedList: BlockIdAttrs & { start: number; type: "1" | "a" | "A" | "i" | "I" | null };
  listItem: BlockIdAttrs;
  taskList: BlockIdAttrs;
  taskItem: BlockIdAttrs & { checked: boolean };
  decisionList: BlockIdAttrs;
  decisionItem: BlockIdAttrs & { state: "decided" | "undecided" };
  blockquote: BlockIdAttrs;
  codeBlock: BlockIdAttrs & { language: string | null; title: string | null; wrap: boolean; lineNumbers: boolean };
  horizontalRule: BlockIdAttrs;
  table: BlockIdAttrs & { numbered: boolean; layout: TableLayout };
  tableRow: Record<string, never>;
  tableHeader: CellAttrs;
  tableCell: CellAttrs;
  image: BlockIdAttrs & {
    attachmentId: string | null;
    blobId: string | null;
    src: string | null;
    alt: string;
    caption: string | null;
    width: number | null;
    naturalWidth: number | null;
    naturalHeight: number | null;
    align: ImageAlign;
  };
  file: BlockIdAttrs & { attachmentId: string | null; blobId: string | null; name: string; size: number | null; mime: string | null };
  embed: BlockIdAttrs & { provider: EmbedProvider | null; url: string | null; height: number | null };
  linkCard: BlockIdAttrs & { url: string | null };
  panel: BlockIdAttrs & { kind: PanelKind; emoji: string | null };
  expand: BlockIdAttrs & { title: string };
  columns: BlockIdAttrs;
  column: { width: number | null };
  toc: BlockIdAttrs & { minLevel: number; maxLevel: number };
  childPages: BlockIdAttrs & { pageId: string | null; depth: number };
  include: BlockIdAttrs & { pageId: string | null; targetBlockId: string | null };
  mathBlock: BlockIdAttrs;
  diagram: BlockIdAttrs & { kind: "mermaid" };
  text: Record<string, never>;
  hardBreak: Record<string, never>;
  pageLink: { pageId: string | null; targetBlockId: string | null };
  entityLink: { kind: string | null; id: string | null; label: string | null };
  mention: { id: string | null; email: string | null; label: string | null };
  date: { date: string | null };
  status: { text: string; tone: StatusTone };
  emoji: { char: string | null; name: string | null };
  math: { latex: string };
}

export type NodeName = keyof NodeAttrsMap;

export interface TextJSON {
  type: "text";
  text: string;
  marks?: MarkJSON[];
}

export type ElementJSON = {
  [K in Exclude<NodeName, "text">]: { type: K; attrs?: Partial<NodeAttrsMap[K]>; content?: NodeJSON[]; marks?: MarkJSON[] };
}[Exclude<NodeName, "text">];

export type NodeJSON = TextJSON | ElementJSON;

export interface DocJSON {
  type: "doc";
  content: NodeJSON[];
}

export const NODE_NAMES: readonly NodeName[] = [
  "doc", "paragraph", "heading", "bulletList", "orderedList", "listItem", "taskList", "taskItem", "decisionList",
  "decisionItem", "blockquote", "codeBlock", "horizontalRule", "table", "tableRow", "tableHeader", "tableCell", "image",
  "file", "embed", "linkCard", "panel", "expand", "columns", "column", "toc", "childPages", "include", "mathBlock",
  "diagram", "text", "hardBreak", "pageLink", "entityLink", "mention", "date", "status", "emoji", "math",
];

export const MARK_NAMES: readonly MarkName[] = [
  "link", "bold", "italic", "underline", "strike", "code", "textColor", "highlight", "subscript", "superscript",
];
