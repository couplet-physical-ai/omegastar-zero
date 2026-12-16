// Input rules: `//` → today's date (+ picker), `$…$` → inline math, `:shortcode:` → emoji once the data is loaded.
import { InputRule, type InputRuleMatch, type Range } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { popKey } from "./state";
import { todayIso } from "./dates";
import { emojiData, rememberEmoji } from "./emoji";

/** `$x^2$` just closed by its second `$`: the opening `$` follows a space/punctuation, no spaces inside the edges. */
const MATH_RE = /(^|[^\w$\\])\$([^\s$](?:[^$\n]*[^\s$\\])?)\$$/;
const MONEY = /^[-+(]?[\d.,]+[kKmMbB%]?(?:\s*[-–]\s*)?$/;
const AMOUNT_THEN_WORD = /^\d[\d.,]*[kKmMbB]?\s+[A-Za-z]/;
/** No formula ends on an operator: "$5/$10", "$5+$", "$5…$10" are prices. */
const OPEN_END = /[-+*/=<>^_,.:;&~…]$/;

/** False for prices and amounts ("$5$", "$5-$", "$5 and$", "$5/$"): only real formulas become math. */
export function looksLikeMath(tex: string): boolean {
  return !!tex.trim() && !MONEY.test(tex) && !AMOUNT_THEN_WORD.test(tex) && !OPEN_END.test(tex);
}

// The atom a rule just made. The next typed character may show it was not meant (a path right after `//`,
// a digit right after `$…$`): that character turns it back into the text typed.
let fresh: PMNode | null = null;
type Next = { next?: string; node?: PMNode };

/** Takes `fresh` if it is a `type` atom: only the very next typed character may undo it. */
function claim(type: string): PMNode | null {
  if (fresh?.type.name !== type) return null;
  const node = fresh;
  fresh = null;
  return node;
}

const lastChar = (text: string, node: PMNode): InputRuleMatch => ({ index: text.length - 1, text: text.slice(-1), data: { next: text.slice(-1), node } });

function charAfter(state: EditorState, pos: number): string {
  const n = state.doc.resolve(pos).nodeAfter;
  return n?.isText ? (n.text ?? "").charAt(0) : "";
}

/** The atom right before `range` back to `source` + the typed character; null when it is not the claimed one. */
function takeBack(state: EditorState, range: Range, data: Next, source: (n: PMNode) => string): void | null {
  const before = state.doc.resolve(range.from).nodeBefore;
  if (!before || before !== data.node) return null;
  const from = range.from - before.nodeSize;
  state.tr.replaceWith(from, range.to, state.schema.text(source(before) + (data.next ?? ""), state.doc.resolve(from).marks()));
  state.tr.setMeta(popKey, null);
}

function findMath(text: string): InputRuleMatch | null {
  const node = claim("math");
  return findInlineMath(text) ?? (node && /\d$/.test(text) ? lastChar(text, node) : null);
}

export function findInlineMath(text: string): InputRuleMatch | null {
  const m = MATH_RE.exec(text);
  if (!m || !looksLikeMath(m[2]!)) return null;
  const index = m.index + m[1]!.length;
  return { index, text: text.slice(index), data: { latex: m[2] } };
}

export function mathRule(): InputRule {
  return new InputRule({
    find: findMath,
    handler: ({ state, range, match }) => {
      const data = (match.data ?? {}) as Next & { latex?: string };
      if (data.node) return takeBack(state, range, data, (n) => `$${String(n.attrs.latex)}$`);
      if (/\d/.test(charAfter(state, range.to))) return null;
      fresh = state.schema.nodes.math!.create({ latex: String(data.latex ?? "") });
      state.tr.replaceWith(range.from, range.to, fresh);
    },
  });
}

/** `//` at the start of a block or after a space or `(` (never in URLs like `https://`). */
export const DATE_RE = /(?:^|[\s(\u00a0])(\/\/)$/;
/** Typed right after a fresh `//` date, these keep it; anything else made it a path or comment (`//srv`, `///`). */
const KEEPS_DATE = /[\s.,;:!?)\]]$/;

/** `//` → date when nothing but space follows the caret; the next character may still take it back. */
export function findDate(text: string): InputRuleMatch | null {
  const node = claim("date");
  if (DATE_RE.test(text)) return { index: text.length - 2, text: "//" };
  return node && !KEEPS_DATE.test(text) ? lastChar(text, node) : null;
}

export function dateRule(): InputRule {
  return new InputRule({
    find: findDate,
    handler: ({ state, range, match }) => {
      const data = (match.data ?? {}) as Next;
      if (data.node) return takeBack(state, range, data, () => "//");
      if (/\S/.test(charAfter(state, range.to))) return null;
      fresh = state.schema.nodes.date!.create({ date: todayIso() });
      state.tr.replaceWith(range.to - 2, range.to, fresh);
      state.tr.setMeta(popKey, { kind: "date", passive: true, isNew: true });
    },
  });
}

export const SHORTCODE_RE = /(?:^|[\s(\u00a0])(:([a-z0-9_+-]{2,64}):)$/;

export function emojiRule(): InputRule {
  return new InputRule({
    find: SHORTCODE_RE,
    handler: ({ state, range, match }) => {
      const e = emojiData()?.byName.get(match[2] ?? "");
      if (!e) return null;
      rememberEmoji(e);
      state.tr.replaceWith(range.to - (match[1] ?? "").length, range.to, state.schema.nodes.emoji!.create({ char: e.char, name: e.name }));
    },
  });
}
