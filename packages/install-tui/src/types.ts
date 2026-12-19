/** The setup progress object of `GET /api/setup/state` and `GET /api/setup/events` (server/src/modules/setup/state.ts). */

export type StepStatus = "pending" | "running" | "done" | "failed";
export type Need = "database" | "domain" | "sso" | "admin";

export interface Step {
  id: string;
  label: string;
  status: StepStatus;
  /** 0 to 100. */
  progress: number;
  detail: string;
}

export interface SetupState {
  phase: string;
  steps: Step[];
  needs: Need | null;
  done: boolean;
  /** Only present for requests that carry the setup token. */
  pairing_code?: string;
}

const STATUSES: readonly string[] = ["pending", "running", "done", "failed"];
const NEEDS: readonly string[] = ["database", "domain", "sso", "admin"];

function asStep(value: unknown): Step | null {
  if (!value || typeof value !== "object") return null;
  const step = value as Record<string, unknown>;
  if (typeof step.id !== "string" || typeof step.status !== "string" || !STATUSES.includes(step.status)) return null;
  const progress = typeof step.progress === "number" && Number.isFinite(step.progress) ? step.progress : 0;
  return {
    id: step.id,
    label: typeof step.label === "string" ? step.label : step.id,
    status: step.status as StepStatus,
    progress: Math.min(100, Math.max(0, progress)),
    detail: typeof step.detail === "string" ? step.detail : "",
  };
}

/** Accepts only objects shaped like a setup state, so a stray event cannot break the screen. */
export function asSetupState(data: unknown): SetupState | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (!Array.isArray(value.steps) || typeof value.done !== "boolean") return null;
  const steps = value.steps.map(asStep).filter((step): step is Step => step !== null);
  const needs = typeof value.needs === "string" && NEEDS.includes(value.needs) ? (value.needs as Need) : null;
  const state: SetupState = {
    phase: typeof value.phase === "string" ? value.phase : "",
    steps,
    needs,
    done: value.done,
  };
  if (typeof value.pairing_code === "string" && value.pairing_code) state.pairing_code = value.pairing_code;
  return state;
}
