// Shared suggestion machinery for every trigger character (/ slash, @ mention, [[ page link, : emoji, ...):
// Tiptap's Suggestion plugin drives a tiny store; one overlay renders whichever menu is open.
import { Extension, type Editor, type Range } from "@tiptap/core";
import { PluginKey, type EditorState } from "@tiptap/pm/state";
import Suggestion, { exitSuggestion, type SuggestionOptions } from "@tiptap/suggestion";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { step, type MenuEntry } from "../../ui/menuStep";

export interface SuggestItem extends MenuEntry {
  /** Runs the pick: replace `range` (the trigger + query) with content. */
  run(editor: Editor, range: Range): void;
}

export interface SuggestState {
  name: string;
  label: string;
  query: string;
  items: SuggestItem[];
  active: number;
  loading: boolean;
  rect: (() => DOMRect | null) | null;
  pick: (item: SuggestItem) => void;
  empty?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** The editor's root: it carries the combobox ARIA while a menu is open. */
  dom: HTMLElement;
}

export const LIST_ID = "os-suggest-list";

let state: SuggestState | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((fn) => fn());
const set = (s: SuggestState | null) => {
  state = s;
  emit();
};

export const suggestStore = {
  get: () => state,
  subscribe(fn: () => void) {
    subs.add(fn);
    return () => subs.delete(fn);
  },
  setActive(i: number) {
    if (state) set({ ...state, active: i });
  },
};

export interface SuggestConfig {
  name: string;
  /** Accessible name of the list ("Insert block", "Mention a person"). */
  label: string;
  char: string;
  startOfLine?: boolean;
  allowSpaces?: boolean;
  allowedPrefixes?: string[] | null;
  /** Characters that must follow the trigger before the menu opens (0 = at once). */
  minQueryLength?: number;
  /** `signal` aborts when the query changes again (cancel the fetch). */
  items(query: string, editor: Editor, signal?: AbortSignal): SuggestItem[] | Promise<SuggestItem[]>;
  empty?: (query: string) => ReactNode;
  footer?: (query: string) => ReactNode;
  /** The editor is gone: stop pending work (a debounced search). */
  destroy?(): void;
  /** Return false to keep the menu closed here. `state` is the new state (editor.state is the one before). */
  allow?(editor: Editor, range: Range, state: EditorState): boolean;
  /** Extra class on the popover (fixed sizes per menu). */
  className?: string;
  /** Debounce for async sources (ms). */
  debounce?: number;
}

type MenuKey = (s: SuggestState, event: KeyboardEvent, close: () => void) => boolean;

const moveActive: MenuKey = (s, event) => {
  if (!s.items.length) return false;
  suggestStore.setActive(step(s.items, s.active, event.key === "ArrowDown" ? 1 : -1));
  return true;
};

const pickActive: MenuKey = (s) => {
  const item = s.items[s.active];
  if (!item) return false;
  s.pick(item);
  return true;
};

const closeMenu: MenuKey = (_s, _event, close) => {
  close();
  return true;
};

/** Keys the open menu takes from the editor; any other key types into the query. */
const MENU_KEYS = new Map<string, MenuKey>([
  ["ArrowDown", moveActive],
  ["ArrowUp", moveActive],
  ["Enter", pickActive],
  ["Tab", pickActive],
  ["Escape", closeMenu],
]);

/** A Tiptap extension that opens the shared suggestion menu for `char`. */
export function suggestExtension(cfg: SuggestConfig) {
  const key = new PluginKey(`osSuggest-${cfg.name}`);
  return Extension.create({
    name: `osSuggest-${cfg.name}`,
    onDestroy: () => cfg.destroy?.(),
    addProseMirrorPlugins() {
      const editor = this.editor;
      let current: SuggestState | null = null;
      const options: SuggestionOptions<SuggestItem, SuggestItem> = {
        editor,
        char: cfg.char,
        pluginKey: key,
        startOfLine: cfg.startOfLine ?? false,
        allowSpaces: cfg.allowSpaces ?? false,
        allowedPrefixes: cfg.allowedPrefixes === undefined ? [" ", "(", "\u00a0"] : cfg.allowedPrefixes,
        minQueryLength: cfg.minQueryLength,
        debounce: cfg.debounce,
        allow: ({ editor: ed, state: st, range }) => ed.isEditable && !st.selection.$from.parent.type.spec.code && (cfg.allow?.(ed, range, st) ?? true),
        items: ({ query, editor: ed, signal }) => cfg.items(query, ed, signal),
        command: ({ editor: ed, range, props }) => props.run(ed, range),
        render: () => {
          let pick: ((item: SuggestItem) => void) | null = null;
          const show = (p: { query: string; items: SuggestItem[]; clientRect?: (() => DOMRect | null) | null; command: (i: SuggestItem) => void }, loading: boolean) => {
            pick = p.command;
            const was = state?.name === cfg.name ? state.active : (current?.active ?? 0);
            const keep = current && current.query === p.query ? Math.min(was, Math.max(0, p.items.length - 1)) : 0;
            current = {
              name: cfg.name,
              label: cfg.label,
              query: p.query,
              items: p.items,
              active: p.items[keep]?.disabled ? step(p.items, keep, 1) : keep,
              loading,
              rect: p.clientRect ?? null,
              pick: (item) => pick?.(item),
              empty: cfg.empty?.(p.query),
              footer: cfg.footer?.(p.query),
              className: cfg.className,
              dom: editor.view.dom,
            };
            set(current);
          };
          return {
            onStart: (p) => show(p, false),
            onUpdate: (p) => show(p, false),
            onExit: () => {
              current = null;
              if (state?.name === cfg.name) set(null);
            },
            onKeyDown: ({ event }) => {
              const s = state;
              if (!s || s.name !== cfg.name) return false;
              const handler = MENU_KEYS.get(event.key);
              // oxlint-disable-next-line unicorn/consistent-function-scoping -- false positive: it reads editor and key from this scope
              const close = () => {
                exitSuggestion(editor.view, key);
                set(null);
              };
              return handler ? handler(s, event, close) : false;
            },
          };
        },
      };
      return [Suggestion(options)];
    },
  });
}

const loadMenu = () => import("./menu");
const Menu = lazy(loadMenu);

/** Mounted once by the editor: the menu's code (list, popover, floating-ui) loads when idle or on first open. */
export function SuggestOverlay() {
  const s = useSyncExternalStore(suggestStore.subscribe, suggestStore.get);
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    const g = globalThis as { requestIdleCallback?: (fn: () => void) => number; cancelIdleCallback?: (id: number) => void };
    if (g.requestIdleCallback && g.cancelIdleCallback) {
      const id = g.requestIdleCallback(() => void loadMenu());
      return () => g.cancelIdleCallback!(id);
    }
    const t = setTimeout(() => void loadMenu(), 1500);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (s) setWanted(true);
  }, [s]);
  return wanted ? (
    <Suspense fallback={null}>
      <Menu />
    </Suspense>
  ) : null;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
