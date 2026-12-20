import { useState } from "react";

import { api, ApiError } from "../api/client";
import { Button, StatusDot, type Tone } from "../ui";
import { overallProgress, type SetupState, type SetupStep, type StepStatus } from "./state";

const TONE: Record<StepStatus, Tone> = { pending: "neutral", running: "info", done: "ok", failed: "error" };
const WORD: Record<StepStatus, string> = { pending: "Waiting", running: "Running", done: "Done", failed: "Failed" };

function Bar({ value, label }: { value: number; label: string }) {
  return (
    <div className="bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <div className="bar__fill" style={{ width: `${value}%` }} />
    </div>
  );
}

function StepRow({ step, onRetry }: { step: SetupStep; onRetry: (id: string) => void }) {
  return (
    <li className={step.parent ? "steps__item steps__item--child" : "steps__item"}>
      <div className="steps__line">
        <span className="steps__label">{step.label}</span>
        <StatusDot tone={TONE[step.status]} label={step.status === "running" && step.progress > 0 ? `${Math.round(step.progress)}%` : WORD[step.status]} />
      </div>
      {step.status === "running" && !step.parent ? <Bar value={step.progress} label={step.label} /> : null}
      {step.detail ? <div className={step.status === "failed" ? "steps__detail steps__detail--error" : "steps__detail"}>{step.detail}</div> : null}
      {step.status === "failed" ? (
        <Button size="sm" onClick={() => onRetry(step.id)}>
          Retry
        </Button>
      ) : null}
    </li>
  );
}

/** The server's install progress: an overall bar and every step, updated from `/api/setup/events`. */
export function ProgressPanel({ state, finished }: { state: SetupState | null; finished: boolean }) {
  const [error, setError] = useState("");
  const retry = (step: string) => {
    setError("");
    api.post("/api/setup/retry", { step }).catch((failure: unknown) => {
      setError(failure instanceof ApiError ? failure.message : String(failure));
    });
  };
  // A server that is already ready may send no step list (the install page after setup): the bar is then full.
  const overall = state ? overallProgress(state.steps) : finished ? 100 : 0;
  return (
    <aside className="progress" aria-label="Server progress">
      <div className="progress__head">
        <h2 className="progress__title">Server</h2>
        {finished || state?.done ? (
          <StatusDot tone="ok" label="Ready" />
        ) : state ? (
          <StatusDot tone="info" label={`${overall}%`} />
        ) : (
          <StatusDot tone="neutral" label="Connecting" />
        )}
      </div>
      <Bar value={overall} label="Overall progress" />
      {state ? (
        <ol className="steps">
          {state.steps.map((step) => (
            <StepRow key={step.id} step={step} onRetry={retry} />
          ))}
        </ol>
      ) : finished ? null : (
        <p className="muted">Waiting for the server…</p>
      )}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </aside>
  );
}
