import { createContext, useContext, useEffect } from "react";

import type { ApiError } from "../../api/client";

/** What the page knows about the engine status that runs in parallel with the records. */
export interface Health {
  /** The status has not answered yet. */
  pending: boolean;
  /** Asks the status again. */
  recheck: () => void;
}

export const HealthContext = createContext<Health>({ pending: false, recheck: () => undefined });

/**
 * Called by a screen with the error of its records. A "crm_unavailable" or a 403 answer makes the page ask the status
 * again. While the status is on its way, the screen shows its loading rows instead of the error.
 * The status then shows the not-ready or the no-access page.
 * Returns true when the error should wait for the status.
 */
export function useUnavailable(error: ApiError | null): boolean {
  const { pending, recheck } = useContext(HealthContext);
  const unavailable = error?.code === "crm_unavailable" || error?.status === 403;
  useEffect(() => {
    if (error?.code === "crm_unavailable" || error?.status === 403) recheck();
  }, [error, recheck]);
  return unavailable && pending;
}
