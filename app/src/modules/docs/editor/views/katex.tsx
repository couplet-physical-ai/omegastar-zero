// Lazy chunk: KaTeX renders math only when a doc contains some (its CSS ships in this chunk too).
import katex from "katex";
import "katex/dist/katex.min.css";
import "../styles/render.css";
import { useLayoutEffect, useMemo, useRef } from "react";

type Remember = (key: string, px: number) => void;
type Out = { ok: true; html: string } | { ok: false; error: string };

/** A one-line error: KaTeX's prefix dropped, capped so it never wraps into a wall of text. */
export function shortError(message: string): string {
  const line = message.replace(/^KaTeX parse error:\s*/, "").split("\n")[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function render(tex: string, display: boolean): Out {
  try {
    return { ok: true, html: katex.renderToString(tex || "\\,", { displayMode: display, throwOnError: true, trust: false, strict: "ignore", maxExpand: 200, maxSize: 50 }) };
  } catch (e) {
    return { ok: false, error: shortError(e instanceof Error ? e.message : "Invalid math") };
  }
}

/** While the source is being edited, the last good render stays (no jump) with the error under it. */
function MathError({ tex, error, display, last }: { tex: string; error: string; display: boolean; last: string | null }) {
  if (!display) return <span className="os-math-error" title={error}>{tex}</span>;
  return (
    <span className="os-render-fail">
      {last ? <span className="os-katex is-stale" dangerouslySetInnerHTML={{ __html: last }} /> : <span className="os-render-src">{tex}</span>}
      <span className="os-render-error" role="status">{error}</span>
    </span>
  );
}

/** `remember` is views/reserve.ts's, passed in: an import would share it with first paint and split its chunk. */
export default function Katex({ tex, display, reserveKey, remember, editing }: { tex: string; display: boolean; reserveKey?: string; remember?: Remember; editing?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const good = useRef<string | null>(null);
  const out = useMemo(() => render(tex, display), [tex, display]);
  // oxlint-disable-next-line react/refs -- keeps the last good render to show during an error
  if (out.ok) good.current = out.html;
  useLayoutEffect(() => {
    if (reserveKey && remember && out.ok && ref.current) remember(reserveKey, ref.current.getBoundingClientRect().height);
  }, [reserveKey, remember, out]);
  // oxlint-disable-next-line react/refs -- keeps the last good render to show during an error
  if (!out.ok) return <MathError tex={tex} error={out.error} display={display} last={editing ? good.current : null} />;
  // KaTeX output with trust:false contains no scripts, links or user HTML.
  return <span ref={ref} className="os-katex" dangerouslySetInnerHTML={{ __html: out.html }} />;
}
