// Lazy chunk: lowlight (highlight.js core) plus one grammar chunk per language, loaded on first use.
import { createLowlight } from "lowlight";
import type { LanguageFn } from "highlight.js";
import "./hljs.css";
import type { Root, RootContent } from "hast";

type Loader = () => Promise<{ default: LanguageFn }>;

const GRAMMARS: Record<string, Loader> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  cmake: () => import("highlight.js/lib/languages/cmake"),
  css: () => import("highlight.js/lib/languages/css"),
  dart: () => import("highlight.js/lib/languages/dart"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  erlang: () => import("highlight.js/lib/languages/erlang"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  groovy: () => import("highlight.js/lib/languages/groovy"),
  haskell: () => import("highlight.js/lib/languages/haskell"),
  html: () => import("highlight.js/lib/languages/xml"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  julia: () => import("highlight.js/lib/languages/julia"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  latex: () => import("highlight.js/lib/languages/latex"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  matlab: () => import("highlight.js/lib/languages/matlab"),
  nginx: () => import("highlight.js/lib/languages/nginx"),
  nix: () => import("highlight.js/lib/languages/nix"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  ocaml: () => import("highlight.js/lib/languages/ocaml"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),
  python: () => import("highlight.js/lib/languages/python"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scala: () => import("highlight.js/lib/languages/scala"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  toml: () => import("highlight.js/lib/languages/ini"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  verilog: () => import("highlight.js/lib/languages/verilog"),
  vhdl: () => import("highlight.js/lib/languages/vhdl"),
  x86asm: () => import("highlight.js/lib/languages/x86asm"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};

/** Languages whose grammars embed others (HTML highlights its <style> and <script>). */
const EMBEDS: Record<string, string[]> = { html: ["css", "javascript"], xml: ["css", "javascript"], markdown: ["xml"], php: ["xml"] };

const lowlight = createLowlight();
const loading = new Map<string, Promise<boolean>>();

export const hasGrammar = (lang: string): boolean => Object.hasOwn(GRAMMARS, lang);
export const isReady = (lang: string): boolean => lowlight.registered(lang);

/** Loads and registers a language (and the ones it embeds); false when unknown or the chunk failed. */
export function ensure(lang: string): Promise<boolean> {
  if (!hasGrammar(lang)) return Promise.resolve(false);
  const loader = GRAMMARS[lang];
  if (lowlight.registered(lang)) return Promise.resolve(true);
  let p = loading.get(lang);
  if (!p) {
    p = Promise.all([loader!(), ...(Object.hasOwn(EMBEDS, lang) ? EMBEDS[lang] : [])!.map(ensure)]).then(
      ([mod]) => {
        lowlight.register(lang, mod.default);
        return true;
      },
      () => {
        loading.delete(lang);
        return false;
      },
    );
    loading.set(lang, p);
  }
  return p;
}

export interface Span {
  from: number;
  to: number;
  cls: string;
}

function walk(nodes: RootContent[], classes: string[], out: Span[], at: { pos: number }) {
  for (const n of nodes) {
    if (n.type === "text") {
      const end = at.pos + n.value.length;
      if (classes.length && end > at.pos) out.push({ from: at.pos, to: end, cls: classes.join(" ") });
      at.pos = end;
    } else if (n.type === "element") {
      const own = (n.properties?.className as string[] | undefined) ?? [];
      walk(n.children as RootContent[], own.length ? [...classes, ...own] : classes, out, at);
    }
  }
}

/** Highlight spans (offsets into `code`) for a registered language. */
export function spans(lang: string, code: string): Span[] {
  const tree: Root = lowlight.highlight(lang, code);
  const out: Span[] = [];
  walk(tree.children, [], out, { pos: 0 });
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
