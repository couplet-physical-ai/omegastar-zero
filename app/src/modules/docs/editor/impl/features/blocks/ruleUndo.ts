// Backspace right after an input rule gives back the typed text. Tiptap's own undoInputRule forgets the rule once
// another transaction lands, and the blockId and trailing-node plugins append one after every block rule.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";

interface Undoable {
  trs: Transaction[];
  from: number;
  to: number;
  text: string;
}

interface RuleMeta {
  transform: Transaction;
  from: number;
  to: number;
  text: string;
}

export const ruleUndoKey = new PluginKey<Undoable | null>("osRuleUndo");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osRuleUndo: {
      /** Reverts the input rule that just ran, leaving the typed text (false when the last change was not a rule). */
      osUndoInputRule: () => ReturnType;
    };
  }
}

const found = new WeakMap<readonly Plugin[], Plugin[]>();

/** Tiptap's input-rules plugins of this state (one per extension; instances change when the editor reconfigures). */
function inputRulesPlugins(state: EditorState): Plugin[] {
  let list = found.get(state.plugins);
  if (!list) {
    list = state.plugins.filter((p) => (p.spec as { isInputRules?: boolean }).isInputRules);
    found.set(state.plugins, list);
  }
  return list;
}

function next(tr: Transaction, prev: Undoable | null, rules: Plugin[]): Undoable | null {
  let ran: RuleMeta | undefined;
  for (const r of rules) ran ??= tr.getMeta(r) as RuleMeta | undefined;
  if (ran) return { trs: [ran.transform], from: ran.from, to: ran.to, text: ran.text };
  if (!prev) return null;
  if (tr.getMeta("appendedTransaction")) return tr.docChanged ? { ...prev, trs: [...prev.trs, tr] } : prev;
  return tr.docChanged || tr.selectionSet ? null : prev;
}

/** The transaction that inverts the rule (and what was appended to it) and restores the typed text. */
export function undoRuleTr(state: EditorState, u: Undoable): Transaction {
  const tr = state.tr;
  for (let i = u.trs.length - 1; i >= 0; i -= 1) {
    const t = u.trs[i];
    for (let j = t!.steps.length - 1; j >= 0; j -= 1) tr.step(t!.steps[j]!.invert(t!.docs[j]!));
  }
  if (u.text === "\n") tr.split(u.from);
  else if (u.text && tr.doc.textBetween(u.from, Math.min(u.to, tr.doc.content.size)) !== u.text) {
    tr.replaceWith(u.from, u.to, state.schema.text(u.text, tr.doc.resolve(u.from).marks()));
  }
  return tr.setMeta(ruleUndoKey, true);
}

export const RuleUndo = Extension.create({
  name: "osRuleUndo",
  addCommands() {
    return {
      osUndoInputRule:
        () =>
        ({ state, dispatch }) => {
          const u = ruleUndoKey.getState(state);
          if (!u) return false;
          if (dispatch) {
            try {
              dispatch(undoRuleTr(state, u));
            } catch {
              return false;
            }
          }
          return true;
        },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<Undoable | null>({
        key: ruleUndoKey,
        state: {
          init: () => null,
          apply: (tr, prev, _old, state) => next(tr, prev, inputRulesPlugins(state)),
        },
      }),
    ];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
