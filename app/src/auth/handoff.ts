import { useCallback, useEffect, useRef, useState } from "react";

import { type Claim, claimHandoff, type Handoff, type HandoffMethod, type LoginAnswer, startHandoff } from "../api/auth";
import { ApiError } from "../api/client";
import { openExternal } from "../api/external";
import { errorText } from "../setup/screens";

export type PollResult = { status: "signed_in"; answer: LoginAnswer } | { status: "expired" } | { status: "cancelled" };

export interface PollOptions {
  claim: () => Promise<Claim>;
  /** When the server stops accepting this handoff, in epoch milliseconds. */
  expiresAt: number;
  intervalMs?: number;
  /** Network or server failures in a row before polling gives up. */
  maxFailures?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const POLL_MS = 2000;
const MAX_FAILURES = 4;

/** A failure worth asking again after: the network, a timeout, rate limiting or a server error. */
export function transient(failure: unknown): boolean {
  if (!(failure instanceof ApiError)) return true;
  return failure.status === 0 || failure.status === 408 || failure.status === 429 || failure.status >= 500;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Asks the server whether the browser finished signing in until it did, the handoff expired or `signal` aborts.
 *  A short run of transient failures is tolerated; anything else is thrown. */
export async function pollHandoff(options: PollOptions): Promise<PollResult> {
  const { claim, expiresAt, intervalMs = POLL_MS, maxFailures = MAX_FAILURES, signal, now = Date.now, sleep = wait } = options;
  let failures = 0;
  for (;;) {
    if (signal?.aborted) return { status: "cancelled" };
    if (now() >= expiresAt) return { status: "expired" };
    try {
      const answer = await claim();
      failures = 0;
      if (signal?.aborted) return { status: "cancelled" };
      if (answer.status !== "pending") return answer;
    } catch (failure) {
      if (signal?.aborted) return { status: "cancelled" };
      failures += 1;
      if (!transient(failure) || failures >= maxFailures) throw failure;
    }
    await sleep(intervalMs, signal);
  }
}

/** The expiry of a handoff in epoch ms; a missing or unreadable time allows ten minutes. */
export function expiryOf(handoff: Pick<Handoff, "expires_at">, now = Date.now()): number {
  const at = Date.parse(handoff.expires_at);
  return Number.isNaN(at) ? now + 10 * 60_000 : at;
}

export type HandoffState =
  | { phase: "idle" }
  | { phase: "starting"; method: HandoffMethod }
  | { phase: "waiting"; method: HandoffMethod; url: string }
  | { phase: "failed"; method: HandoffMethod; message: string };

/** Signs in through the system browser: start a handoff, open its page, poll until the browser finished. */
export function useHandoff(onSignedIn: (answer: LoginAnswer) => Promise<void>) {
  const [state, setState] = useState<HandoffState>({ phase: "idle" });
  const abort = useRef<AbortController | null>(null);
  const signedIn = useRef(onSignedIn);
  useEffect(() => {
    signedIn.current = onSignedIn;
  });
  useEffect(() => () => abort.current?.abort(), []);
  const cancel = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
    setState({ phase: "idle" });
  }, []);
  const start = useCallback(async (method: HandoffMethod) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setState({ phase: "starting", method });
    try {
      const handoff = await startHandoff(method);
      if (controller.signal.aborted) return;
      await openExternal(handoff.url);
      setState({ phase: "waiting", method, url: handoff.url });
      const result = await pollHandoff({ claim: () => claimHandoff(handoff), expiresAt: expiryOf(handoff), signal: controller.signal });
      if (result.status === "cancelled") return;
      if (result.status === "expired") {
        setState({ phase: "failed", method, message: "The sign-in page timed out. Start again." });
        return;
      }
      await signedIn.current(result.answer);
    } catch (failure) {
      if (!controller.signal.aborted) setState({ phase: "failed", method, message: errorText(failure) });
    }
  }, []);
  const reopen = useCallback(() => {
    if (state.phase === "waiting") void openExternal(state.url).catch(() => undefined);
  }, [state]);
  return { state, start, cancel, reopen };
}
