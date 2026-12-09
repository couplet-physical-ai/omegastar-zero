export type StepStatus = "pending" | "running" | "done" | "failed";
export type Need = "database" | "domain" | "sso" | "admin";

export interface SetupStep {
  id: string;
  label: string;
  status: StepStatus;
  progress: number;
  detail?: string | null;
  parent?: string | null;
}

/** `GET /api/setup/state` (contract/setup-api.md). */
export interface SetupState {
  phase: string;
  steps: SetupStep[];
  needs: Need | null;
  done: boolean;
}

export type Screen = "deploy" | "pair" | Need | "working" | "done";

/** Mean progress of the top-level steps, 0-100; a done step counts as 100. */
export function overallProgress(steps: readonly SetupStep[]): number {
  const top = steps.filter((step) => !step.parent);
  if (top.length === 0) return 0;
  const sum = top.reduce((total, step) => total + (step.status === "done" ? 100 : clamp(step.progress)), 0);
  return Math.round(sum / top.length);
}

const clamp = (value: number): number => Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));

/** The screen the server asks for: its pending input, then "done", else "working". */
export function screenFor(state: SetupState): Screen {
  if (state.done) return "done";
  return state.needs ?? "working";
}

/** The failed step setup waits on, when nothing else is still running; it needs a retry. */
export function stalledOn(steps: readonly SetupStep[]): SetupStep | null {
  if (steps.some((step) => step.status === "running")) return null;
  return steps.find((step) => step.status === "failed") ?? null;
}

/** Accepts only objects shaped like a setup state, so a stray event cannot break the wizard. */
export function asSetupState(data: unknown): SetupState | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Partial<SetupState>;
  if (!Array.isArray(value.steps) || typeof value.done !== "boolean") return null;
  return {
    phase: typeof value.phase === "string" ? value.phase : "",
    steps: value.steps,
    needs: value.needs ?? null,
    done: value.done,
  };
}
