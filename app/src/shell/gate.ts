// Which screen a module page painted last, per person, server and module, kept in memory for the session.
// The kept marker holds no module data: only that the readiness call last answered "content" (ready and on).
// A page opened again paints its content shell (frame, title, tabs, skeleton rows) at once from it,
// while the call runs again. Everything the page shows comes from this visit's fresh answers.
// When the call answers with a state instead (not installed, starting, off, no access), the page shows that.
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, api } from "../api/client";
import { useRefresh } from "../mobile/pull";
import { useSession } from "./session";
import type { Loaded } from "./useLoad";

/** The only value a kept entry holds: the page last painted its content. */
const CONTENT = "content";

const kept = new Map<string, typeof CONTENT>();
/** The person and server the kept entries belong to; another one clears them. */
let owner: string | null = null;

/** Forgets every kept marker: on sign-out, when another person signs in and when the server changes. */
export function forgetGates(): void {
  kept.clear();
}

/** The kept markers, for tests: keys and values. */
export function keptGates(): [string, string][] {
  return [...kept.entries()];
}

/** The server the API client talks to now: the transport's base. */
const serverOf = (): string => api.url("/");

/** Clears the store when the person or the server is not the one its markers belong to. */
function ownedBy(person: string, server: string): void {
  const next = `${person}\n${server}`;
  if (owner === next) return;
  kept.clear();
  owner = next;
}

const asApiError = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError(0, "client_error", error instanceof Error ? error.message : String(error));

interface GateState<T> {
  id: string;
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  kept: boolean;
}

const fresh = <T,>(id: string): GateState<T> => ({ id, data: undefined, error: null, loading: true, kept: kept.has(id) });

export interface Gate<T> extends Loaded<T> {
  /** The last answer for this person, server and module was "content": the page may paint its content shell. */
  kept: boolean;
}

/** By default an answer is "content" when it is not null. */
const present = (data: unknown): boolean => data !== null && data !== undefined;

/**
 * Runs `module`'s readiness call `load` on mount and whenever `key` changes, as `useLoad` does.
 * `data` is only this visit's answer. `kept` says the last answer was content (`isContent`), so the page may
 * paint its content shell before `data` arrives; anything that needs `data` waits for it.
 * `load` is told whether that shell is on screen, so a page can ask less while it shows it.
 * An error the server answered (a state, or no access) drops the marker. A lost request keeps it.
 */
export function useGate<T>(module: string, load: (showing: boolean) => Promise<T>, key: string, isContent: (data: T) => boolean = present): Gate<T> {
  const person = useSession().me.id;
  const server = serverOf();
  ownedBy(person, server);
  const id = `${person}\n${server}\n${module}\n${key}`;
  const [state, setState] = useState<GateState<T>>(() => fresh<T>(id));
  const [round, setRound] = useState(0);
  const latest = useRef({ load, isContent });
  useEffect(() => {
    latest.current = { load, isContent };
  });
  const run = useCallback((wanted: string, _round: number) => {
    let live = true;
    latest.current.load(kept.has(wanted)).then(
      (data) => {
        // An answer that lands after the person or server changed keeps nothing.
        const content = latest.current.isContent(data);
        if (content && owner !== null && wanted.startsWith(`${owner}\n`)) kept.set(wanted, CONTENT);
        else kept.delete(wanted);
        if (live) setState({ id: wanted, data, error: null, loading: false, kept: content });
      },
      (failure: unknown) => {
        const error = asApiError(failure);
        const answered = error.status > 0;
        if (answered) kept.delete(wanted);
        if (live) {
          setState((old) => ({
            id: wanted,
            data: answered || old.id !== wanted ? undefined : old.data,
            error,
            loading: false,
            kept: kept.has(wanted),
          }));
        }
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => run(id, round), [run, id, round]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  useRefresh(reload);
  const current = state.id === id ? state : fresh<T>(id);
  return { data: current.data, error: current.error, loading: current.loading, reload, kept: current.kept };
}
