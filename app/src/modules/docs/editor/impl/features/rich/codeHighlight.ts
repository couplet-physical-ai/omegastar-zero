// Syntax highlighting for code blocks as decorations: only blocks touched by a transaction are re-highlighted,
// grammars load lazily (./hljs) once the overlay kicks the plugin, so first paint and hidden tabs load nothing.
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { canonicalLanguage } from "./languages";

export interface Span {
  from: number;
  to: number;
  cls: string;
}

/** What the plugin needs from a highlighter (the lazy hljs module, or a stub in tests). */
export interface Highlighter {
  isReady(lang: string): boolean;
  hasGrammar(lang: string): boolean;
  ensure(lang: string): Promise<boolean>;
  spans(lang: string, code: string): Span[];
}

interface HlState {
  decos: DecorationSet;
  /** Languages seen without a loaded grammar (the view loads them once kicked). */
  missing: string[];
  kicked: boolean;
  /** Code blocks highlighted by the last transaction (tests and debugging). */
  touched: number;
}

type Meta = { kick: true } | { loaded: string };

export const codeHighlightKey = new PluginKey<HlState>("osCodeHighlight");
const CODE = "codeBlock";

let lazyHl: Highlighter | null = null;
const loadHl = (): Promise<Highlighter> => import("./hljs").then((m) => (lazyHl = m));

/** Changed ranges of a transaction, in the coordinates of its final doc. */
export function changedRanges(tr: Transaction): [number, number][] {
  const out: [number, number][] = [];
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_a, _b, from, to) => out.push([rest.map(from, -1), rest.map(to, 1)]));
  });
  return out;
}

function codeBlocksIn(doc: PMNode, ranges: [number, number][]): Map<number, PMNode> {
  const hits = new Map<number, PMNode>();
  const size = doc.content.size;
  for (const [a, b] of ranges) {
    doc.nodesBetween(Math.max(0, a - 1), Math.min(size, b + 1), (node, pos) => {
      if (node.type.name === CODE) hits.set(pos, node);
      return !node.isTextblock;
    });
  }
  return hits;
}

function allCodeBlocks(doc: PMNode, lang?: string): Map<number, PMNode> {
  const hits = new Map<number, PMNode>();
  doc.descendants((node, pos) => {
    if (node.type.name === CODE && (!lang || canonicalLanguage(node.attrs.language) === lang)) hits.set(pos, node);
    return !node.isTextblock;
  });
  return hits;
}

// highlight.js scope classes (lowlight: `hljs-` + scope, sub-scopes as `name_`, `name__`): nothing else reaches
// the DOM, whatever a grammar, a sub-language span or an injected highlighter emits.
const SCOPES = "addition attr attribute built_in bullet char character class code comment deletion doctag emphasis function keyframePosition keyword link literal meta name number operator params property punctuation quote regex regexp section selector-attr selector-class selector-id selector-pseudo selector-tag string strong subst symbol tag template-variable title type variable";
const SUBS = "class_ constant_ dispatch_ escape_ function_ language_ prompt_ inherited__ invoke__";
export const COLOUR_CLASSES: ReadonlySet<string> = new Set([...SCOPES.split(" ").map((s) => `hljs-${s}`), ...SUBS.split(" ")]);
const closed = (cls: string) => cls.split(" ").filter((c) => COLOUR_CLASSES.has(c)).join(" ");

const cache = new WeakMap<PMNode, Span[]>();
/** Huge pasted blocks stay plain: typing in them must stay instant. */
const MAX_CHARS = 60_000;

function blockDecos(hl: Highlighter | null, node: PMNode, pos: number, missing: Set<string>): Decoration[] {
  const lang = canonicalLanguage(node.attrs.language);
  if (!lang || !node.textContent || node.content.size > MAX_CHARS) return [];
  if (!hl?.isReady(lang)) {
    if (!hl || hl.hasGrammar(lang)) missing.add(lang);
    return [];
  }
  let spans = cache.get(node);
  if (!spans) cache.set(node, (spans = hl.spans(lang, node.textContent)));
  return spans.flatMap((s) => ((c) => (c ? [Decoration.inline(pos + 1 + s.from, pos + 1 + s.to, { class: c })] : []))(closed(s.cls)));
}

function rehighlight(hl: Highlighter | null, set: DecorationSet, doc: PMNode, blocks: Map<number, PMNode>, missing: Set<string>): DecorationSet {
  let next = set;
  for (const [pos, node] of blocks) {
    next = next.remove(next.find(pos, pos + node.nodeSize));
    next = next.add(doc, blockDecos(hl, node, pos, missing));
  }
  return next;
}

function dirtyBlocks(tr: Transaction, meta: Meta | undefined, kicked: boolean): Map<number, PMNode> {
  if (meta && "kick" in meta) return allCodeBlocks(tr.doc);
  if (meta && "loaded" in meta) return allCodeBlocks(tr.doc, meta.loaded);
  return kicked && tr.docChanged ? codeBlocksIn(tr.doc, changedRanges(tr)) : new Map();
}

function apply(hl: () => Highlighter | null, tr: Transaction, prev: HlState): HlState {
  const meta = tr.getMeta(codeHighlightKey) as Meta | undefined;
  if (!tr.docChanged && !meta) return prev;
  const kicked = prev.kicked || !!(meta && "kick" in meta);
  const decos = tr.docChanged ? prev.decos.map(tr.mapping, tr.doc) : prev.decos;
  const blocks = dirtyBlocks(tr, meta, kicked);
  if (!blocks.size) return { ...prev, decos, kicked };
  const missing = new Set<string>();
  return { decos: rehighlight(hl(), decos, tr.doc, blocks, missing), missing: [...missing], kicked, touched: blocks.size };
}

const views = new WeakMap<EditorView, HighlightView>();

class HighlightView {
  private requested = new Set<string>();
  readonly pending = new Set<Promise<unknown>>();
  private dead = false;

  constructor(
    private view: EditorView,
    private load: () => Promise<Highlighter>,
  ) {
    views.set(view, this);
  }

  update() {
    const st = codeHighlightKey.getState(this.view.state);
    if (!st?.kicked) return;
    for (const lang of st.missing) this.request(lang);
  }

  private request(lang: string) {
    if (this.requested.has(lang)) return;
    this.requested.add(lang);
    const p: Promise<unknown> = this.load()
      .then((hl) => hl.ensure(lang))
      .then((ok) => {
        if (ok && !this.dead) this.view.dispatch(this.view.state.tr.setMeta(codeHighlightKey, { loaded: lang }).setMeta("addToHistory", false));
      })
      .catch(() => this.requested.delete(lang))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  destroy() {
    this.dead = true;
  }
}

/** The plugin; `highlighter` replaces the lazy module (tests). */
export function codeHighlightPlugin(highlighter?: Highlighter): Plugin<HlState> {
  const hl = () => highlighter ?? lazyHl;
  const load = highlighter ? () => Promise.resolve(highlighter) : loadHl;
  return new Plugin<HlState>({
    key: codeHighlightKey,
    state: {
      init: () => ({ decos: DecorationSet.empty, missing: [], kicked: false, touched: 0 }),
      apply: (tr, prev) => apply(hl, tr, prev),
    },
    view: (view) => new HighlightView(view, load),
    props: { decorations: (state: EditorState) => codeHighlightKey.getState(state)?.decos },
  });
}

/** Resolves once every grammar this view asked for has loaded and its colour is in the doc (kick first). */
export async function highlightSettled(view: EditorView): Promise<void> {
  const hv = views.get(view);
  while (hv?.pending.size) await Promise.all(hv.pending);
}

/** Starts highlighting (the overlay calls this once visible, after first paint); a destroyed view stays as it is. */
export function kickHighlighting(view: EditorView): void {
  if (view.isDestroyed || codeHighlightKey.getState(view.state)?.kicked) return;
  view.dispatch(view.state.tr.setMeta(codeHighlightKey, { kick: true }).setMeta("addToHistory", false));
}

export const CodeHighlight = Extension.create<{ highlighter?: Highlighter }>({
  name: "osCodeHighlight",
  addOptions: () => ({ highlighter: undefined }),
  addProseMirrorPlugins() {
    return [codeHighlightPlugin(this.options.highlighter)];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
