// Everything the slash menu can insert, in display order. Ids are stored in localStorage (recent picks): never rename.
import type { ChainedCommands, Editor } from "@tiptap/core";
import {
  AtSign, Boxes, Calendar, CircleCheck, CircleDot, Code, Columns2, Columns3, FileText, FolderTree, HardDrive,
  Heading1, Heading2, Heading3, Heading4, Heading5, Heading6, Image, Info, Lightbulb, Link2, List, ListChecks,
  ListCollapse, ListOrdered, Minus, Network, Omega, OctagonX, Paperclip, PenTool, Pilcrow, Presentation, Radical,
  Sheet, Sigma, Signpost, Smile, SquarePlay, StickyNote, Table, TableOfContents, TextQuote, TriangleAlert, Video, FileSymlink,
  FileInput, type LucideIcon,
} from "lucide-react";
import type { OsCommand } from "../commands";
import type { EmbedProvider, PanelKind } from "../../../../schema/types";

export const GROUPS = ["Basic", "Lists", "Media", "Layout", "Inline", "Advanced"] as const;
export type SlashGroup = (typeof GROUPS)[number];

export interface SlashItem {
  id: string;
  label: string;
  group: SlashGroup;
  icon: LucideIcon;
  description: string;
  /** Other names people type (Confluence and Notion names, markdown, short codes). */
  aliases?: readonly string[];
  /** Related words that should find it. */
  keywords?: readonly string[];
  /** The markdown (or trigger) shortcut shown on the right. */
  hint?: string;
  /** Feature command; the item stays hidden until its owner registers it (unless `chain` is a fallback). */
  cmd?: OsCommand;
  args?: readonly unknown[];
  /** Built-in Tiptap chain, appended after "/query" is deleted (one transaction). */
  chain?: (c: ChainedCommands, editor: Editor) => ChainedCommands;
  /** Extra context rule (columns only at the top level, no table inside a table). */
  where?: (editor: Editor) => boolean;
  /** What "X can't go here" calls it, when not its label ("Columns" for both column layouts). */
  noun?: string;
}

const HEADING_ICONS = [Heading1, Heading2, Heading3, Heading4, Heading5, Heading6];
const HEADING_TEXT = ["Largest heading", "Large heading", "Medium heading", "Small heading", "Smaller heading", "Smallest heading"];

const heading = (level: number): SlashItem => ({
  id: `heading${level}`,
  label: `Heading ${level}`,
  group: "Basic",
  icon: HEADING_ICONS[level - 1]!,
  description: HEADING_TEXT[level - 1]!,
  aliases: [`h${level}`, "#".repeat(level), `title ${level}`],
  keywords: ["heading", "header", "title", "section"],
  hint: "#".repeat(level),
  chain: (c) => c.setNode("heading", { level }),
});

const keepOr = (active: string, fn: (c: ChainedCommands) => ChainedCommands) => (c: ChainedCommands, ed: Editor) =>
  ed.isActive(active) ? c : fn(c);

/** Always offered: in a plain paragraph it only removes "/query"; elsewhere it turns the block into one. */
const toParagraph = (c: ChainedCommands, ed: Editor) => (ed.can().setNode("paragraph") ? c.setNode("paragraph") : c);

const topLevel = (ed: Editor) => ed.state.selection.$from.depth <= 1;
const notInTable = (ed: Editor) => !ed.isActive("table");

const BASIC: SlashItem[] = [
  { id: "paragraph", label: "Normal text", group: "Basic", icon: Pilcrow, description: "Plain text", aliases: ["paragraph", "text", "p", "body"], keywords: ["plain", "clear formatting"], chain: toParagraph },
  ...[1, 2, 3, 4, 5, 6].map(heading),
  { id: "quote", label: "Quote", group: "Basic", icon: TextQuote, description: "Quote someone or a source", aliases: ["blockquote", ">", "citation"], keywords: ["cite", "pull quote"], hint: ">", chain: keepOr("blockquote", (c) => c.setBlockquote()) },
  { id: "codeBlock", label: "Code block", group: "Basic", icon: Code, description: "Code with syntax highlighting", aliases: ["code snippet", "snippet", "```", "pre", "noformat"], keywords: ["code", "syntax", "program", "monospace"], hint: "```", cmd: "osInsertCodeBlock", chain: (c) => c.setCodeBlock() },
  { id: "divider", label: "Divider", group: "Basic", icon: Minus, description: "Separate sections with a line", aliases: ["hr", "---", "horizontal rule", "rule", "separator"], keywords: ["line", "break"], hint: "---", chain: (c) => c.setHorizontalRule() },
  { id: "table", label: "Table", group: "Basic", icon: Table, description: "Rows and columns", aliases: ["grid", "matrix"], keywords: ["spreadsheet", "cells", "rows", "columns"], cmd: "osInsertTable", chain: (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }), where: notInTable, noun: "Tables" },
];

const LISTS: SlashItem[] = [
  { id: "bulletList", label: "Bulleted list", group: "Lists", icon: List, description: "A simple list", aliases: ["list", "bullet list", "unordered list", "ul", "-", "*"], keywords: ["bullets", "points"], hint: "-", chain: keepOr("bulletList", (c) => c.toggleBulletList()) },
  { id: "orderedList", label: "Numbered list", group: "Lists", icon: ListOrdered, description: "A list with numbers", aliases: ["list", "ordered list", "ol", "1.", "numbering"], keywords: ["numbers", "steps"], hint: "1.", chain: keepOr("orderedList", (c) => c.toggleOrderedList()) },
  { id: "taskList", label: "Task list", group: "Lists", icon: ListChecks, description: "Track tasks with checkboxes", aliases: ["list", "todo", "to-do list", "checklist", "action items", "[]"], keywords: ["checkbox", "tasks"], hint: "[]", chain: keepOr("taskList", (c) => c.toggleTaskList()) },
  { id: "decision", label: "Decision", group: "Lists", icon: Signpost, description: "Record a decision", aliases: ["decision log", "decisions"], keywords: ["decided", "agreed", "outcome"], cmd: "osInsertDecision" },
];

const EMBEDS: [EmbedProvider, string, LucideIcon, string, string[]][] = [
  ["youtube", "YouTube", SquarePlay, "Embed a YouTube video", ["yt", "video"]],
  ["loom", "Loom", Video, "Embed a Loom recording", ["video", "screen recording"]],
  ["gdrive", "Google Drive", HardDrive, "Embed a file from Drive", ["drive", "gdrive"]],
  ["gdocs", "Google Docs", FileText, "Embed a Google Doc", ["gdoc", "document"]],
  ["gsheets", "Google Sheets", Sheet, "Embed a spreadsheet", ["gsheet", "spreadsheet"]],
  ["gslides", "Google Slides", Presentation, "Embed a presentation", ["gslides", "deck", "slides"]],
  ["figma", "Figma", PenTool, "Embed a Figma design", ["design", "prototype"]],
  ["canvas", "Canvas", Omega, "Embed a canvas", ["canvas", "whiteboard"]],
];

const MEDIA: SlashItem[] = [
  { id: "image", label: "Image", group: "Media", icon: Image, description: "Upload or link an image", aliases: ["picture", "photo", "img", "screenshot"], keywords: ["upload", "media", "gif"], cmd: "osInsertImage" },
  { id: "file", label: "File", group: "Media", icon: Paperclip, description: "Attach a file", aliases: ["attachment", "upload", "pdf"], keywords: ["document", "media"], cmd: "osInsertFile" },
  ...EMBEDS.map(([provider, label, icon, description, aliases]): SlashItem => ({
    id: `embed-${provider}`, label, group: "Media", icon, description, aliases, keywords: ["embed", "iframe", "widget"],
    cmd: "osInsertEmbed", args: [undefined, { provider }],
  })),
  { id: "linkCard", label: "Link card", group: "Media", icon: Link2, description: "A link with its preview", aliases: ["bookmark", "link preview", "smart link", "card"], keywords: ["url", "web", "unfurl", "link"], cmd: "osInsertLinkCard" },
];

const PANELS: [PanelKind, string, LucideIcon, string, string[]][] = [
  ["info", "Info panel", Info, "Highlight information", ["info", "callout", "panel"]],
  ["note", "Note panel", StickyNote, "Add a side note", ["note", "callout"]],
  ["tip", "Tip panel", Lightbulb, "Share a tip or best practice", ["tip", "hint", "callout"]],
  ["warning", "Warning panel", TriangleAlert, "Warn readers about a risk", ["warning", "caution", "callout"]],
  ["error", "Error panel", OctagonX, "Call out a problem", ["error", "danger", "alert", "callout"]],
  ["success", "Success panel", CircleCheck, "Confirm an outcome", ["success", "done", "check", "callout"]],
];

const LAYOUT: SlashItem[] = [
  ...PANELS.map(([kind, label, icon, description, aliases]): SlashItem => ({
    id: `panel-${kind}`, label, group: "Layout", icon, description, aliases, keywords: ["panel", "callout", "admonition", "box"],
    cmd: "osInsertPanel", args: [kind],
  })),
  { id: "expand", label: "Expand", group: "Layout", icon: ListCollapse, description: "Hide content until it is opened", aliases: ["toggle", "collapse", "collapsible", "details", "accordion"], keywords: ["spoiler", "fold", "show more"], cmd: "osInsertExpand" },
  { id: "columns2", label: "2 columns", group: "Layout", icon: Columns2, description: "Put blocks side by side", aliases: ["two columns", "columns", "layout"], keywords: ["side by side", "split", "section"], cmd: "osInsertColumns", args: [2], where: topLevel, noun: "Columns" },
  { id: "columns3", label: "3 columns", group: "Layout", icon: Columns3, description: "Three blocks side by side", aliases: ["three columns", "columns", "layout"], keywords: ["side by side", "split", "section"], cmd: "osInsertColumns", args: [3], where: topLevel, noun: "Columns" },
];

const INLINE: SlashItem[] = [
  { id: "mention", label: "Mention", group: "Inline", icon: AtSign, description: "Mention a person", aliases: ["@", "person", "user"], keywords: ["people", "tag", "notify", "assign"], hint: "@", cmd: "osInsertMention" },
  { id: "pageLink", label: "Page link", group: "Inline", icon: FileSymlink, description: "Link to another page", aliases: ["[[", "link to page", "internal link"], keywords: ["page", "link", "reference"], hint: "[[", cmd: "osInsertPageLink" },
  { id: "entityLink", label: "Entity link", group: "Inline", icon: Boxes, description: "Link a record", aliases: ["record", "omega star link"], keywords: ["order", "part", "item", "object", "link"], cmd: "osInsertEntityLink" },
  { id: "date", label: "Date", group: "Inline", icon: Calendar, description: "Insert a date", aliases: ["//", "today", "due date"], keywords: ["calendar", "deadline", "time", "day"], hint: "//", cmd: "osInsertDate" },
  { id: "status", label: "Status", group: "Inline", icon: CircleDot, description: "A status label", aliases: ["lozenge", "badge", "label"], keywords: ["state", "progress", "tag"], cmd: "osInsertStatus" },
  { id: "emoji", label: "Emoji", group: "Inline", icon: Smile, description: "Insert an emoji", aliases: [":", "emoticon", "smiley"], keywords: ["icon", "reaction", "face"], hint: ":", cmd: "osInsertEmoji" },
  { id: "inlineMath", label: "Inline math", group: "Inline", icon: Radical, description: "A formula inside the line", aliases: ["$", "inline latex", "inline equation"], keywords: ["latex", "katex", "formula", "math", "equation"], hint: "$", cmd: "osInsertInlineMath" },
];

const ADVANCED: SlashItem[] = [
  { id: "toc", label: "Table of contents", group: "Advanced", icon: TableOfContents, description: "Links to this page's headings", aliases: ["toc", "contents", "outline"], keywords: ["headings", "index", "navigation"], cmd: "osInsertToc" },
  { id: "childPages", label: "Child pages", group: "Advanced", icon: FolderTree, description: "List the pages under this one", aliases: ["children display", "children", "subpages", "page tree"], keywords: ["pages", "tree", "index"], cmd: "osInsertChildPages" },
  { id: "include", label: "Include page", group: "Advanced", icon: FileInput, description: "Show another page's content, live", aliases: ["excerpt include", "include", "excerpt", "transclude"], keywords: ["embed page", "reuse", "sync"], cmd: "osInsertInclude" },
  { id: "mathBlock", label: "Math block", group: "Advanced", icon: Sigma, description: "A LaTeX equation on its own line", aliases: ["latex", "katex", "equation", "$$", "tex"], keywords: ["formula", "math"], cmd: "osInsertMathBlock" },
  { id: "diagram", label: "Mermaid diagram", group: "Advanced", icon: Network, description: "A diagram written as text", aliases: ["mermaid", "diagram", "flowchart"], keywords: ["chart", "graph", "sequence", "gantt", "uml"], cmd: "osInsertDiagram" },
];

export const CATALOG: readonly SlashItem[] = [...BASIC, ...LISTS, ...MEDIA, ...LAYOUT, ...INLINE, ...ADVANCED];
