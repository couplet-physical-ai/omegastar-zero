// What a person calls each block (menus, pickers, screen-reader announcements).
import type { Node as PMNode } from "@tiptap/pm/model";

export const BLOCK_NAMES: Record<string, string> = {
  paragraph: "Normal text", heading: "Heading", bulletList: "Bulleted list", orderedList: "Numbered list", taskList: "Task list",
  decisionList: "Decisions", blockquote: "Quote", codeBlock: "Code block", table: "Table", image: "Image", file: "File",
  embed: "Embed", linkCard: "Link card", panel: "Panel", expand: "Expand", columns: "Columns", toc: "Table of contents",
  childPages: "Child pages", include: "Include", mathBlock: "Math", diagram: "Diagram", horizontalRule: "Divider",
  listItem: "List item", taskItem: "Task", decisionItem: "Decision", column: "Column",
};

/** "Heading 2", "Task", or the schema name when the block has no name of its own. */
export function blockName(node: PMNode): string {
  if (node.type.name === "heading") return `Heading ${node.attrs.level}`;
  return BLOCK_NAMES[node.type.name] ?? node.type.name;
}
