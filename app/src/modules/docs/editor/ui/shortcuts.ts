// One table of editor shortcuts: tooltips, the shortcut sheet and docs read it (bindings in Tiptap notation).
export interface Shortcut {
  id: string;
  label: string;
  keys: string[];
  group: "Text" | "Blocks" | "Lists" | "Tables" | "Insert" | "Links" | "Navigation" | "Editing";
  /** Confluence users know it under this binding too (shown as a note when it differs). */
  confluence?: string;
  /** Shown in the sheet: how to get it without a key, or why the familiar key is not bound. */
  note?: string;
}

export const SHORTCUTS: Shortcut[] = [
  { id: "bold", label: "Bold", keys: ["Mod-b"], group: "Text" },
  { id: "italic", label: "Italic", keys: ["Mod-i"], group: "Text" },
  { id: "underline", label: "Underline", keys: ["Mod-u"], group: "Text" },
  { id: "strike", label: "Strikethrough", keys: ["Mod-Shift-s"], group: "Text" },
  { id: "code", label: "Inline code", keys: ["Mod-Shift-m"], group: "Text", confluence: "Mod-Shift-m" },
  { id: "highlight", label: "Highlight", keys: ["Mod-Shift-h"], group: "Text" },
  { id: "clearFormat", label: "Clear formatting", keys: [], group: "Text" },
  { id: "p", label: "Normal text", keys: ["Mod-Alt-0"], group: "Blocks", confluence: "Ctrl-0" },
  { id: "h1", label: "Heading 1", keys: ["Mod-Alt-1"], group: "Blocks", confluence: "Ctrl-1" },
  { id: "h2", label: "Heading 2", keys: ["Mod-Alt-2"], group: "Blocks", confluence: "Ctrl-2" },
  { id: "h3", label: "Heading 3", keys: ["Mod-Alt-3"], group: "Blocks", confluence: "Ctrl-3" },
  { id: "h4", label: "Heading 4", keys: ["Mod-Alt-4"], group: "Blocks" },
  { id: "h5", label: "Heading 5", keys: ["Mod-Alt-5"], group: "Blocks" },
  { id: "h6", label: "Heading 6", keys: ["Mod-Alt-6"], group: "Blocks" },
  { id: "quote", label: "Quote", keys: [], group: "Blocks", note: "Type > and a space at the start of a line" },
  { id: "codeBlock", label: "Code block", keys: ["Mod-Alt-c"], group: "Blocks" },
  { id: "blockOptions", label: "Options for the block at the caret (table toolbar, code, panel, columns)", keys: ["Mod-Alt-o"], group: "Blocks" },
  { id: "decisionToggle", label: "Toggle done (task) or decided (decision)", keys: ["Mod-Enter"], group: "Blocks" },
  { id: "alignLeft", label: "Align left", keys: ["Mod-Shift-l"], group: "Blocks" },
  { id: "alignCenter", label: "Align center", keys: [], group: "Blocks", note: "No key: Google Docs' key for it is the app's Ask about this page" },
  { id: "alignRight", label: "Align right", keys: ["Mod-Shift-r"], group: "Blocks" },
  { id: "alignJustify", label: "Justify", keys: ["Mod-Shift-j"], group: "Blocks" },
  { id: "bullets", label: "Bulleted list", keys: ["Mod-Shift-8", "Mod-Shift-b"], group: "Lists", confluence: "Mod-Shift-b" },
  { id: "numbers", label: "Numbered list", keys: ["Mod-Shift-7"], group: "Lists", confluence: "Mod-Shift-n" },
  { id: "tasks", label: "Task list", keys: ["Mod-Shift-9"], group: "Lists" },
  { id: "indent", label: "Indent list item", keys: ["Tab"], group: "Lists" },
  { id: "outdent", label: "Outdent list item", keys: ["Shift-Tab"], group: "Lists" },
  { id: "tableNext", label: "Next / previous cell (Tab in the last cell adds a row)", keys: ["Tab", "Shift-Tab"], group: "Tables" },
  { id: "tableRowBelow", label: "Add a row below", keys: ["Mod-Enter"], group: "Tables" },
  { id: "tableToolbar", label: "Focus the table toolbar", keys: ["Mod-Alt-o"], group: "Tables" },
  { id: "link", label: "Insert or edit link", keys: ["Mod-k"], group: "Links" },
  { id: "slash", label: "Insert anything", keys: ["/"], group: "Insert" },
  { id: "mention", label: "Mention a person", keys: ["@"], group: "Insert" },
  { id: "pageLink", label: "Link a page", keys: ["[["], group: "Insert" },
  { id: "emoji", label: "Emoji", keys: [":"], group: "Insert" },
  { id: "date", label: "Date", keys: ["//"], group: "Insert" },
  { id: "inlineMath", label: "Inline math ($…$)", keys: ["$"], group: "Insert" },
  { id: "hardBreak", label: "Line break", keys: ["Shift-Enter"], group: "Insert" },
  { id: "find", label: "Find and replace", keys: ["Mod-f"], group: "Editing" },
  { id: "undo", label: "Undo", keys: ["Mod-z"], group: "Editing" },
  { id: "redo", label: "Redo", keys: ["Mod-Shift-z", "Mod-y"], group: "Editing" },
  { id: "shortcuts", label: "Keyboard shortcuts", keys: ["Mod-/"], group: "Navigation" },
  { id: "toolbar", label: "Move focus to the toolbar", keys: ["Alt-F10"], group: "Navigation" },
  { id: "blockMenu", label: "Open the block menu", keys: ["Alt-Enter"], group: "Navigation" },
  { id: "comment", label: "Comment on the selection", keys: ["Mod-Alt-m"], group: "Editing", confluence: "Mod-Alt-m" },
];

export const shortcut = (id: string): Shortcut | undefined => SHORTCUTS.find((s) => s.id === id);
