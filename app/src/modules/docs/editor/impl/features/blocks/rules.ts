// Markdown habits as you type. Mark rules follow CommonMark flanking, so
// `2 * 3 * 4` and `snake_case_word` stay text. Node rules add what Tiptap's defaults miss; those defaults stay on.
import { Extension, InputRule, markInputRule, markPasteRule, textblockTypeInputRule, wrappingInputRule, type PasteRule } from "@tiptap/core";
import type { MarkType, Schema } from "@tiptap/pm/model";

/** Emphasis delimiters per mark, longest first (bold's `**` must win over italic's `*`). */
const EMPHASIS: [mark: string, delimiter: string][] = [
  ["bold", "**"],
  ["bold", "__"],
  ["strike", "~~"],
  ["highlight", "=="],
  ["italic", "*"],
  ["italic", "_"],
];

/** `(?:^|\s)(<d>content<d>)`: opens on a delimiter not followed by space, closes on one not preceded by space. */
export function emphasisPattern(delimiter: string, global: boolean): RegExp {
  const char = `\\${delimiter[0]}`;
  const open = delimiter.replace(/./g, (piece) => `\\${piece}`);
  const body = `${open}(?![\\s${char}])([^${char}]*[^\\s${char}])${open}(?!\\s+${open})`;
  return global ? new RegExp(`(?:^|\\s)(${body})`, "g") : new RegExp(`(?:^|\\s)(${body})$`);
}

const CODE_INPUT = /(^|[^`])`([^`]+)`(?!`)$/;
const CODE_PASTE = /(^|[^`])`([^`]+)`(?!`)/g;

function markRules(schema: Schema): InputRule[] {
  const out: InputRule[] = EMPHASIS.filter(([m]) => schema.marks[m]).map(([m, d]) => markInputRule({ find: emphasisPattern(d, false), type: schema.marks[m]! }));
  if (schema.marks.code) out.push(markInputRule({ find: CODE_INPUT, type: schema.marks.code }));
  return out;
}

export function markPasteRules(schema: Schema): PasteRule[] {
  const out = EMPHASIS.filter(([m]) => schema.marks[m]).map(([m, d]) => markPasteRule({ find: emphasisPattern(d, true), type: schema.marks[m] as MarkType }));
  if (schema.marks.code) out.push(markPasteRule({ find: CODE_PASTE, type: schema.marks.code }));
  return out;
}

const LIST_PARENTS = new Set(["bulletList", "orderedList"]);

/** `[ ] ` / `[x] ` at the start of a bullet or numbered item's first line turns that item into a task (`- [ ] `). */
function taskInListRule(): InputRule {
  return new InputRule({
    find: /^\s*\[([ xX])?\]\s$/,
    handler: ({ state, range, match, chain }) => {
      const $from = state.doc.resolve(range.from);
      if ($from.depth < 3 || $from.parent.type.name !== "paragraph" || $from.index(-1) !== 0) return null;
      if ($from.node(-1).type.name !== "listItem" || !LIST_PARENTS.has($from.node(-2).type.name)) return null;
      const checked = (match[1] ?? " ").toLowerCase() === "x";
      chain().deleteRange(range).toggleTaskList().updateAttributes("taskItem", { checked }).run();
    },
  });
}

function nodeRules(schema: Schema): InputRule[] {
  const { orderedList, taskItem, codeBlock } = schema.nodes;
  return [
    taskInListRule(),
    wrappingInputRule({ find: /^\s*\[([ xX])?\]\s$/, type: taskItem!, getAttributes: (m) => ({ checked: (m[1] ?? "").toLowerCase() === "x" }) }),
    wrappingInputRule({
      find: /^(\d+)\)\s$/,
      type: orderedList!,
      getAttributes: (m) => ({ start: Number(m[1]) }),
      joinPredicate: (m, node) => node.childCount + Number(node.attrs.start) === Number(m[1]),
    }),
    textblockTypeInputRule({ find: /^```([A-Za-z0-9_+#.-]{1,32})?[\s\n]$/, type: codeBlock!, getAttributes: (m) => ({ language: m[1] ? m[1].toLowerCase() : null }) }),
  ];
}

/** Runs before the node defaults (higher priority), so these rules win where both match. */
export const BlockInputRules = Extension.create({
  name: "osBlockInputRules",
  priority: 200,
  addInputRules() {
    return [...nodeRules(this.editor.schema), ...markRules(this.editor.schema)];
  },
  addPasteRules() {
    return markPasteRules(this.editor.schema);
  },
});
