// Dev-only input latency probe: keydown → end of input handling ("work") and → next frame ("paint").
// Read with `window.__osLatency.report()`; reset with `.reset()`; `.dispatchBench()` times the editor alone.
interface Sample {
  work: number;
  paint: number;
}

const samples: Sample[] = [];

function pct(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].toSorted((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
}

interface ViewLike {
  state: { doc: { content: { size: number }; resolve(p: number): { parent: { isTextblock: boolean } } }; tr: { insertText(t: string, p: number): unknown } };
  dispatch(tr: unknown): void;
}

/** Median ms of `n` programmatic one-character dispatches mid-document (every plugin + y-sync + DOM). */
async function dispatchBench(n = 15): Promise<number> {
  const el = document.querySelector(".ProseMirror") as unknown as { editor?: { view: ViewLike } } | null;
  const view = el?.editor?.view;
  if (!view) return -1;
  let p = Math.floor(view.state.doc.content.size / 2);
  while (!view.state.doc.resolve(p).parent.isTextblock) p += 1;
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = performance.now();
    view.dispatch(view.state.tr.insertText("x", p));
    times.push(performance.now() - t);
    await new Promise((r) => setTimeout(r, 30));
  }
  return pct(times, 50);
}

export function installLatencyProbe(): void {
  document.addEventListener(
    "keydown",
    (e) => {
      if (!(e.target instanceof HTMLElement) || !e.target.closest(".ProseMirror")) return;
      const t0 = performance.now();
      let work = 0;
      const ch = new MessageChannel();
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- setting onmessage also starts the port
      ch.port1.onmessage = () => {
        work = performance.now() - t0;
      };
      ch.port2.postMessage(0);
      requestAnimationFrame(() => setTimeout(() => samples.push({ work: work || performance.now() - t0, paint: performance.now() - t0 })));
    },
    true,
  );
  const w = window as unknown as Record<string, unknown>;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- a dev-only global for the latency probe
  w.__osLatency = {
    dispatchBench,
    reset: () => void (samples.length = 0),
    report: () => {
      const work = samples.map((s) => s.work);
      const paint = samples.map((s) => s.paint);
      return { n: samples.length, work: { p50: pct(work, 50), p95: pct(work, 95), max: pct(work, 100) }, paint: { p50: pct(paint, 50), p95: pct(paint, 95), max: pct(paint, 100) } };
    },
  };
}
