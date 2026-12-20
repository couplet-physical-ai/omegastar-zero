// Work that may wait until the browser has nothing else to do.

/** Where there is no `requestIdleCallback` (Safari and the iPhone app), the pause after which the task runs. */
export const IDLE_FALLBACK_MS = 300;

/** The longest a task waits for an idle moment on a busy page. */
const IDLE_TIMEOUT_MS = 3_000;

/** Runs `task` once the browser is idle. Answers a function that cancels it if it has not run. */
export function whenIdle(task: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(() => task(), { timeout: IDLE_TIMEOUT_MS });
    return () => window.cancelIdleCallback(id);
  }
  const id = setTimeout(task, IDLE_FALLBACK_MS);
  return () => clearTimeout(id);
}
