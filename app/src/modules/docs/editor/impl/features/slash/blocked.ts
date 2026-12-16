// A block the person names that cannot go at the caret (columns in a list, a table in a table): the menu says so
// instead of "No blocks match", and a keyword match never stands in for the block they named.
import type { Editor } from "@tiptap/core";
import { hasCommand } from "../commands";
import { CATALOG, type SlashItem } from "./catalog";
import { nameScore, WORD_START } from "./rank";

const PLACES: [readonly string[], string][] = [
  [["tableCell", "tableHeader"], "inside a table"],
  [["listItem", "taskItem", "decisionItem"], "inside a list"],
  [["panel"], "inside a panel"],
  [["expand"], "inside an expand"],
  [["column"], "inside columns"],
  [["blockquote"], "inside a quote"],
];

/** The innermost container around the caret, in words. */
function place(editor: Editor): string {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    const name = $from.node(d).type.name;
    const hit = PLACES.find(([names]) => names.includes(name));
    if (hit) return hit[1];
  }
  return "here";
}

/** This editor can make it somewhere (its command is registered, or it has a built-in chain). */
const exists = (editor: Editor, it: SlashItem) => (!!it.cmd && hasCommand(editor, it.cmd)) || !!it.chain;

function bestNamed(query: string, items: readonly SlashItem[]): { item: SlashItem | null; score: number } {
  let best: { item: SlashItem | null; score: number } = { item: null, score: 0 };
  for (const item of items) {
    const score = nameScore(query, item);
    if (score > best.score) best = { item, score };
  }
  return best;
}

/** The left-out block the query names (from a word start) at least as well as anything offered here. */
export function namedBlocked(query: string, editor: Editor, offered: readonly SlashItem[]): SlashItem | null {
  if (query.trim().length < 2) return null;
  const here = new Set(offered);
  const blocked = bestNamed(query, CATALOG.filter((it) => !here.has(it) && exists(editor, it)));
  if (!blocked.item || blocked.score < WORD_START) return null;
  return blocked.score >= bestNamed(query, offered).score ? blocked.item : null;
}

export const cantGoHere = (item: SlashItem, editor: Editor): string => `${item.noun ?? item.label} can't go ${place(editor)}`;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
