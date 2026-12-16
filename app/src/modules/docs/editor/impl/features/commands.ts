// The insert/convert commands each feature provides, so the slash menu, toolbar and block menu can call them
// without importing each other. Owners declare the real signatures with `declare module "@tiptap/core"`.
import type { Editor } from "@tiptap/core";

export const COMMANDS = {
  /** media */
  osInsertImage: "media",
  osInsertFile: "media",
  osInsertEmbed: "media",
  osInsertLinkCard: "media",
  /** inline (each opens its picker or inserts the trigger character) */
  osInsertMention: "inline",
  osInsertPageLink: "inline",
  osInsertEntityLink: "inline",
  osInsertDate: "inline",
  osInsertStatus: "inline",
  osInsertEmoji: "inline",
  osInsertInlineMath: "inline",
  /** rich blocks */
  osInsertPanel: "rich",
  osInsertExpand: "rich",
  osInsertColumns: "rich",
  osInsertToc: "rich",
  osInsertChildPages: "rich",
  osInsertInclude: "rich",
  osInsertMathBlock: "rich",
  osInsertDiagram: "rich",
  osInsertCodeBlock: "rich",
  osInsertDecision: "rich",
  /** tables */
  osInsertTable: "tables",
  /** blocks (block menu and slash share these) */
  osTurnInto: "blocks",
  osDuplicateBlock: "blocks",
  osDeleteBlock: "blocks",
} as const;

export type OsCommand = keyof typeof COMMANDS;

/** Runs a feature command if it is registered (true when it ran). */
export function runCommand(editor: Editor, name: OsCommand, ...args: unknown[]): boolean {
  const fn = (editor.commands as unknown as Record<string, ((...a: unknown[]) => boolean) | undefined>)[name];
  return typeof fn === "function" ? fn(...args) : false;
}

export const hasCommand = (editor: Editor, name: OsCommand): boolean =>
  typeof (editor.commands as unknown as Record<string, unknown>)[name] === "function";
