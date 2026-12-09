import { useCallback, useEffect, useRef, useState } from "react";

export interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: unknown;
  refresh(): void;
}

interface Settled<T> {
  key: string;
  nonce: number;
  data: T | null;
  error: unknown;
}

/** Runs `load()` whenever `key` changes or `refresh()` is called; a null key loads nothing. Keeps the last data
 *  of the same key while reloading. */
export function useAsync<T>(key: string | null, load: () => Promise<T>): AsyncState<T> {
  const loadRef = useRef(load);
  const [nonce, setNonce] = useState(0);
  const [s, setS] = useState<Settled<T> | null>(null);
  useEffect(() => {
    loadRef.current = load;
  });
  useEffect(() => {
    if (key === null) return undefined;
    let live = true;
    const done = (data: T | null, error: unknown) => {
      if (live) setS({ key, nonce, data, error });
    };
    loadRef.current().then(
      (data) => done(data, null),
      (error: unknown) => done(null, error ?? new Error("failed")),
    );
    return () => {
      live = false;
    };
  }, [key, nonce]);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  if (key === null) return { data: null, loading: false, error: null, refresh };
  const same = s !== null && s.key === key;
  const loading = !same || s.nonce !== nonce;
  return { data: same ? s.data : null, loading, error: same && !loading ? s.error : null, refresh };
}
