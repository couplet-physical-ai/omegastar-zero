// An async search behind a suggestion menu: debounced, stale queries dropped before they hit the network,
// answers cached per query, and a status so the menu can say "Searching…", "No matches" or "Search failed".
export type SearchStatus = "pending" | "done" | "error";

export interface SearchSource<T> {
  get(q: string): T[] | Promise<T[]>;
  status(q: string): SearchStatus;
  /** True when `q` was searched and matched nothing. */
  none(q: string): boolean;
  /** The editor is gone: a debounced search still waiting never runs. */
  stop(): void;
}

const MAX = 60;

export function searchSource<T>(search: (q: string) => Promise<T[]> | null | undefined, wait: number): SearchSource<T> {
  const done = new Map<string, T[]>();
  const failed = new Set<string>();
  let latest = "";
  let stopped = false;
  const waits = new Map<ReturnType<typeof setTimeout>, () => void>();
  const pause = () =>
    new Promise<void>((r) => {
      const t = setTimeout(() => (waits.delete(t), r()), wait);
      waits.set(t, r);
    });
  const keep = (q: string, v: T[]) => {
    done.set(q, v);
    if (done.size > MAX) done.delete(done.keys().next().value as string);
  };
  const run = async (q: string): Promise<T[]> => {
    await pause();
    if (stopped || latest !== q) return [];
    try {
      const v = await search(q);
      keep(q, Array.isArray(v) ? v : []);
      failed.delete(q);
      return done.get(q)!;
    } catch {
      failed.add(q);
      return [];
    }
  };
  return {
    get(q) {
      latest = q;
      return done.get(q) ?? run(q);
    },
    status: (q) => (done.has(q) ? "done" : failed.has(q) ? "error" : "pending"),
    none: (q) => done.get(q)?.length === 0,
    stop() {
      stopped = true;
      waits.forEach((r, t) => (clearTimeout(t), r()));
      waits.clear();
    },
  };
}

/** Applies `fn` to a value or a promise of one, staying synchronous when it can. */
export function mapMaybe<A, B>(v: A | Promise<A>, fn: (a: A) => B): B | Promise<B> {
  return v instanceof Promise ? v.then(fn) : fn(v);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
