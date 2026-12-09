import type { DocContent } from "./types";

export function contentText(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const node = content as { type?: string; text?: string; content?: unknown[] };
  if (node.type === "text") return node.text ?? "";
  const children = Array.isArray(node.content) ? node.content.map(contentText) : [];
  const text = children.join("");
  return ["paragraph", "heading", "listItem", "taskItem", "blockquote", "codeBlock"].includes(node.type ?? "") ? `${text}\n` : text;
}

export function contentLines(content: DocContent): string[] {
  return contentText(content).split("\n").map((line) => line.trim()).filter(Boolean);
}

export interface DiffLine {
  before: string;
  after: string;
  changed: boolean;
}

export function compareContent(before: DocContent, after: DocContent): DiffLine[] {
  const oldLines = contentLines(before);
  const newLines = contentLines(after);
  return Array.from({ length: Math.max(oldLines.length, newLines.length) }, (_, index) => {
    const left = oldLines[index] ?? "";
    const right = newLines[index] ?? "";
    return { before: left, after: right, changed: left !== right };
  });
}
