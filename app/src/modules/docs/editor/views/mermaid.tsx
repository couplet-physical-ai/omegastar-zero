// Lazy chunk: mermaid renders diagrams only when a doc contains one, in strict security mode, themed from the
// app's tokens; it re-renders when html[data-theme] changes.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { inertSvg } from "./mermaidSvg";
import "../styles/render.css";

type Mermaid = typeof import("mermaid").default;
type Theme = "dark" | "light";
const readTheme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

const themeSubs = new Set<() => void>();
let observer: MutationObserver | null = null;

export function subscribeTheme(fn: () => void): () => void {
  themeSubs.add(fn);
  if (!observer && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => themeSubs.forEach((f) => f()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return () => {
    themeSubs.delete(fn);
    if (themeSubs.size || !observer) return;
    observer.disconnect();
    observer = null;
  };
}

/** Mermaid's "base" theme fed from the app tokens (hex values), so diagrams sit in the page like any block. */
function themeVariables(theme: Theme): Record<string, string | boolean> {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const dark = theme === "dark";
  const ink = v("--ink", dark ? "#f4f4f6" : "#151515");
  const ink2 = v("--ink-2", dark ? "#9c9c9d" : "#6a6b6c");
  const line = v("--line-2", dark ? "#2f3031" : "#cdcece");
  const node = v("--elev", dark ? "#202123" : "#ffffff");
  const panel = v("--panel", dark ? "#151515" : "#ffffff");
  const panel2 = v("--panel-2", dark ? "#1b1c1e" : "#f4f4f6");
  return {
    darkMode: dark,
    background: panel,
    fontFamily: v("--font", "system-ui, sans-serif"),
    fontSize: "14px",
    primaryColor: node,
    primaryTextColor: ink,
    primaryBorderColor: ink2,
    secondaryColor: panel2,
    tertiaryColor: panel2,
    lineColor: ink2,
    textColor: ink,
    edgeLabelBackground: panel,
    clusterBkg: panel2,
    clusterBorder: line,
    noteBkgColor: panel2,
    noteTextColor: ink,
    noteBorderColor: line,
  };
}

/** Keys an `%%{init}%%` directive in the doc may not set: mermaid's own list, every key that writes CSS, and
 * htmlLabels (labels stay SVG text). */
const SECURE = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "themeCSS", "themeVariables", "fontFamily", "altFontFamily", "htmlLabels"];

let configured: Theme | null = null;
let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

function configure(mermaid: Mermaid, theme: Theme) {
  if (configured === theme) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    secure: SECURE,
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: themeVariables(theme),
    htmlLabels: false,
    flowchart: { htmlLabels: false },
  });
  configured = theme;
}

/** One render at a time: mermaid's configuration is global. */
function renderSvg(source: string, theme: Theme): Promise<string> {
  const run = async () => {
    // Imported here, not on top: a static import lists mermaid's dozen chunks in first paint's preload map.
    const mermaid = (await import("mermaid")).default;
    configure(mermaid, theme);
    seq += 1;
    const id = `os-mermaid-${seq}`;
    try {
      return inertSvg((await mermaid.render(id, source)).svg);
    } finally {
      document.getElementById(`d${id}`)?.remove();
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

/** First line of mermaid's message ("Parse error on line 2"), without its trailing colon. */
export function shortDiagramError(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "Invalid diagram";
  const line = msg.split("\n")[0]!.trim().replace(/:$/, "");
  return line.length > 120 ? `${line.slice(0, 119)}…` : line || "Invalid diagram";
}

const cache = new Map<string, { svg: string } | { error: string }>();
const CACHE_MAX = 200;
const DEBOUNCE_MS = 200;

function put(key: string, value: { svg: string } | { error: string }) {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

function useDiagram(source: string, theme: Theme, editing: boolean) {
  const key = `${theme}\n${source}`;
  const hit = cache.get(key);
  const [svg, setSvg] = useState<string | null>(hit && "svg" in hit ? hit.svg : null);
  const [error, setError] = useState<string | null>(hit && "error" in hit ? hit.error : null);
  useEffect(() => {
    const done = cache.get(key);
    if (done) {
      // oxlint-disable-next-line react/set-state-in-effect -- shows a cached render at once
      if ("svg" in done) setSvg(done.svg);
      setError("error" in done ? done.error : null);
      return;
    }
    let live = true;
    const ok = (out: string) => {
      put(key, { svg: out });
      if (!live) return;
      setSvg(out);
      setError(null);
    };
    const fail = (e: unknown) => {
      const message = shortDiagramError(e);
      put(key, { error: message });
      if (live) setError(message);
    };
    const go = () => renderSvg(source, theme).then(ok, fail);
    const timer = editing ? setTimeout(go, DEBOUNCE_MS) : null;
    if (!timer) void go();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [key, source, theme, editing]);
  return { svg, error };
}

/** `remember` is views/reserve.ts's, passed in (see katex.tsx). */
export default function Mermaid({ source, reserveKey, remember, editing = false }: { source: string; reserveKey?: string; remember?: (key: string, px: number) => void; editing?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => "dark" as Theme);
  const { svg, error } = useDiagram(source, theme, editing);
  useLayoutEffect(() => {
    if (reserveKey && remember && svg && !error && ref.current) remember(reserveKey, ref.current.getBoundingClientRect().height);
  }, [reserveKey, remember, svg, error]);
  const showSvg = svg && (!error || editing);
  return (
    <div className="os-diagram-render">
      {showSvg ? (
        // Strict mode sanitizes labels but keeps `click A href` links and directive CSS; inertSvg drops both.
        <div ref={ref} className={error ? "os-mermaid is-stale" : "os-mermaid"} dangerouslySetInnerHTML={{ __html: svg }} />
      ) : error && editing ? null : (
        <pre className="os-diagram-src">{source}</pre>
      )}
      {error ? <span className="os-render-error" role="status">{error}</span> : null}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
