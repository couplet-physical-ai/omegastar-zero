// Find and replace: inline decorations, mapped through edits and recounted after typing pauses; replace all is one
// undo step. Moving to a match opens the expands around it; replace all opens every expand it edits.
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { openExpandsAt } from "./reveal";
import { nearest, search, type FindOptions, type Match } from "./search";

export interface FindState {
  opts: FindOptions;
  matches: Match[];
  current: number;
  decos: DecorationSet;
  /** Matches [from, to) that carry decorations (all of them up to MAX_DECORATED, else a window around the current). */
  shown: [number, number];
  /** The doc changed since the last count (a refresh is scheduled). */
  stale: boolean;
  /** Bumped whenever the person moves to a match (set, step, replace): the view reveals it. */
  seq: number;
}

type Action = { type: "set"; opts: FindOptions } | { type: "go"; index: number } | { type: "refresh"; at?: number } | { type: "close" };

export const findKey = new PluginKey<FindState>("osFind");
export const REFRESH_MS = 150;
/** Past this many matches only a window around the current one is painted (a one-letter query on a long page). */
export const MAX_DECORATED = 1000;
const EMPTY_OPTS: FindOptions = { query: "", caseSensitive: false, wholeWord: false };
const HIT = "os-find-hit";
const CUR = "os-find-cur";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osFind: {
      osFindSet: (opts: FindOptions) => ReturnType;
      /** Moves to the next (1) or previous (-1) match, wrapping. */
      osFindStep: (dir: 1 | -1) => ReturnType;
      osFindClose: () => ReturnType;
      osReplaceCurrent: (text: string) => ReturnType;
      osReplaceAll: (text: string) => ReturnType;
    };
  }
}

const empty = (): FindState => ({ opts: EMPTY_OPTS, matches: [], current: -1, decos: DecorationSet.empty, shown: [0, 0], stale: false, seq: 0 });

function windowAround(n: number, current: number): [number, number] {
  if (n <= MAX_DECORATED) return [0, n];
  const start = Math.max(0, Math.min(n - MAX_DECORATED, current - MAX_DECORATED / 2));
  return [start, start + MAX_DECORATED];
}

function decorated(doc: EditorState["doc"], matches: Match[], current: number): Pick<FindState, "decos" | "shown"> {
  const shown = windowAround(matches.length, current);
  const decos: Decoration[] = [];
  for (let i = shown[0]; i < shown[1]; i += 1) decos.push(Decoration.inline(matches[i]!.from, matches[i]!.to, { class: i === current ? `${HIT} ${CUR}` : HIT }));
  return { decos: DecorationSet.create(doc, decos), shown };
}

function computed(doc: EditorState["doc"], opts: FindOptions, at: number): FindState {
  const matches = search(doc, opts);
  const current = nearest(matches, at);
  return { opts, matches, current, ...decorated(doc, matches, current), stale: false, seq: 0 };
}

function moveCurrent(s: FindState, doc: EditorState["doc"], index: number): FindState {
  const old = s.matches[s.current];
  const next = s.matches[index];
  if (!next) return s;
  if (index < s.shown[0] || index >= s.shown[1]) return { ...s, current: index, ...decorated(doc, s.matches, index) };
  let decos = s.decos;
  const swap = (m: Match, cls: string) => {
    decos = decos.remove(decos.find(m.from, m.to).filter((d) => d.from === m.from && d.to === m.to));
    decos = decos.add(doc, [Decoration.inline(m.from, m.to, { class: cls })]);
  };
  if (old) swap(old, HIT);
  swap(next, `${HIT} ${CUR}`);
  return { ...s, current: index, decos };
}

function mapped(s: FindState, tr: Transaction): FindState {
  const matches: Match[] = [];
  let current = -1;
  s.matches.forEach((m, i) => {
    const from = tr.mapping.map(m.from, 1);
    const to = tr.mapping.map(m.to, -1);
    if (to <= from) return;
    if (i === s.current) current = matches.length;
    matches.push({ from, to });
  });
  return { ...s, matches, current, decos: s.decos.map(tr.mapping, tr.doc), stale: true };
}

const movesToMatch = (a: Action) => a.type === "set" || a.type === "go" || (a.type === "refresh" && a.at !== undefined);

function act(a: Action, tr: Transaction, s: FindState, state: EditorState): FindState {
  return { ...actOn(a, tr, s, state), seq: s.seq + (movesToMatch(a) ? 1 : 0) };
}

function actOn(a: Action, tr: Transaction, s: FindState, state: EditorState): FindState {
  const at = () => s.matches[s.current]?.from ?? state.selection.from;
  switch (a.type) {
    case "close":
      return empty();
    case "set":
      return computed(tr.doc, a.opts, at());
    case "refresh":
      return computed(tr.doc, s.opts, a.at ?? at());
    default:
      return moveCurrent(s, tr.doc, a.index);
  }
}

function apply(tr: Transaction, s: FindState, state: EditorState): FindState {
  const a = tr.getMeta(findKey) as Action | undefined;
  if (a) return act(a, tr, s, state);
  if (!tr.docChanged || !s.opts.query) return s;
  return mapped(s, tr);
}

/** Schedules the recount while the doc keeps changing; only while a query is open. */
function refresher() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return {
    update(v: EditorView) {
      const s = findKey.getState(v.state);
      clear();
      if (s?.stale && s.opts.query) timer = setTimeout(() => v.dispatch(v.state.tr.setMeta(findKey, { type: "refresh" })), REFRESH_MS);
    },
    destroy: clear,
  };
}

/** Opens the expands around the current match each time the person moves to one. */
function revealer() {
  let seen = 0;
  return (v: EditorView) => {
    const s = findKey.getState(v.state);
    if (!s || s.seq === seen) return;
    seen = s.seq;
    const m = s.matches[s.current];
    if (m) openExpandsAt(v.state.doc, m.from);
  };
}

function findView() {
  const r = refresher();
  const reveal = revealer();
  return {
    update(v: EditorView) {
      r.update(v);
      reveal(v);
    },
    destroy: r.destroy,
  };
}

/** Starts a separate undo step (Collaboration's undo merges edits closer than 500 ms). */
function undoBoundary(state: EditorState): void {
  yUndoPluginKey.getState(state)?.undoManager?.stopCapturing();
}

function replaceRange(tr: Transaction, m: Match, text: string): void {
  if (text) tr.insertText(text, m.from, m.to);
  else tr.delete(m.from, m.to);
}

export const findState = (editor: Editor): FindState | undefined => findKey.getState(editor.state);

const actionCommand =
  (a: Action) =>
  ({ tr }: { tr: Transaction }) => {
    tr.setMeta(findKey, a);
    return true;
  };

export const FindReplace = Extension.create({
  name: "osFind",
  addCommands() {
    return {
      osFindSet: (opts) => actionCommand({ type: "set", opts }),
      osFindClose: () => actionCommand({ type: "close" }),
      osFindStep:
        (dir) =>
        ({ state, tr }) => {
          const s = findKey.getState(state);
          if (!s?.matches.length) return false;
          const n = s.matches.length;
          tr.setMeta(findKey, { type: "go", index: (s.current + dir + n) % n } satisfies Action);
          return true;
        },
      osReplaceCurrent:
        (text) =>
        ({ state, tr, editor, dispatch }) => {
          const m = findKey.getState(state)?.matches[findKey.getState(state)!.current];
          if (!m || !editor.isEditable) return false;
          if (dispatch) {
            replaceRange(tr, m, text);
            tr.setMeta(findKey, { type: "refresh", at: m.from + text.length } satisfies Action);
          }
          return true;
        },
      osReplaceAll:
        (text) =>
        ({ state, tr, editor, dispatch }) => {
          const s = findKey.getState(state);
          if (!s?.matches.length || !editor.isEditable) return false;
          if (dispatch) {
            undoBoundary(state);
            for (const m of s.matches) openExpandsAt(state.doc, m.from);
            for (let i = s.matches.length - 1; i >= 0; i -= 1) replaceRange(tr, s.matches[i]!, text);
            tr.setMeta(findKey, { type: "refresh" } satisfies Action);
            setTimeout(() => undoBoundary(editor.state), 0);
          }
          return true;
        },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<FindState>({
        key: findKey,
        state: { init: empty, apply },
        props: { decorations: (state) => findKey.getState(state)?.decos },
        view: findView,
      }),
    ];
  },
});
