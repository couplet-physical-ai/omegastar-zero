// A short memory of which document types an approval workflow covers.
// Every document list needs that answer, and it changes only when an admin edits the ERP's workflows.
// So it is kept per engine address for 60 s.
// Installing, reconfiguring, restoring or removing the ERP forgets it.

import type { AppState } from "../../core/index.ts";

/** How long the answer is kept, counted from when its read began. */
export const WORKFLOWS_TTL_MS = 60_000;

interface Kept {
  /** The answer by engine address, with when its read began in `performance.now()` time. */
  byEngine: Map<string, { at: number; doctypes: string[] }>;
  /** Counts the forgets, so a read that overlapped one is not kept. */
  changes: number;
}

const KEPT = new WeakMap<AppState, Kept>();

function kept(state: AppState): Kept {
  let found = KEPT.get(state);
  if (found === undefined) {
    found = { byEngine: new Map(), changes: 0 };
    KEPT.set(state, found);
  }
  return found;
}

/** The answer kept for the engine at `base`, if its read began less than 60 s before `now`. */
export function keptWorkflows(state: AppState, base: string, now: number): string[] | null {
  const found = kept(state).byEngine.get(base);
  return found === undefined || now - found.at >= WORKFLOWS_TTL_MS ? null : found.doctypes;
}

/** The forget count now; pass it to `keepWorkflows` when the read is done. */
export function workflowChanges(state: AppState): number {
  return kept(state).changes;
}

/** Keeps `doctypes` for the engine at `base`, unless the ERP was set up again since the read began at `since`. */
export function keepWorkflows(state: AppState, base: string, doctypes: string[], since: number, at: number): void {
  const memory = kept(state);
  if (since !== memory.changes) return;
  memory.byEngine.set(base, { at, doctypes });
}

/** Forgets every kept answer, after the ERP was installed, configured, restored or removed. */
export function forgetWorkflows(state: AppState): void {
  const memory = kept(state);
  memory.changes += 1;
  memory.byEngine.clear();
}
