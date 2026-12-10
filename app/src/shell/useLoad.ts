import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "../api/client";
import { useRefresh } from "../mobile/pull";

export interface Loaded<T> {
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
}

const asApiError = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError(0, "client_error", error instanceof Error ? error.message : String(error));

/** Runs `load` on mount and whenever `key` changes; `reload` runs it again. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ data: T | undefined; error: ApiError | null; loading: boolean }>({
    data: undefined,
    error: null,
    loading: true,
  });
  const [round, setRound] = useState(0);
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  const run = useCallback((_key: string, _round: number) => {
    let live = true;
    latest.current().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error: unknown) => live && setState((old) => ({ data: old.data, error: asApiError(error), loading: false })),
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => run(key, round), [run, key, round]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  useRefresh(reload);
  return { ...state, reload };
}
