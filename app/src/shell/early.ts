// A module page's first data request, started beside its readiness call on a first visit instead of after it.
// The page's content takes the answer when it mounts. A failed early answer is never shown: the content asks again.

/** How long an early answer stays for its reader once it came back (ms). */
export const EARLY_MS = 3_000;

interface Early {
  at: number;
  settled: boolean;
  answer: Promise<unknown>;
}

const early = new Map<string, Early>();

/** Starts `load` now for the component that will read `key`. */
export function startEarly(key: string, load: () => Promise<unknown>): void {
  const answer = load();
  const entry: Early = { at: performance.now(), settled: false, answer };
  const settle = () => {
    entry.at = performance.now();
    entry.settled = true;
  };
  answer.then(settle, settle);
  early.set(key, entry);
}

/** The answer [`startEarly`] began for `key`, once, while it is out or fresh; otherwise, or when it failed, `load()`. */
export function takeEarly<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = early.get(key);
  early.delete(key);
  if (hit === undefined || (hit.settled && performance.now() - hit.at >= EARLY_MS)) return load();
  return (hit.answer as Promise<T>).catch(() => load());
}
