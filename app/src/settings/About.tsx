import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api/client";
import type { Health } from "../host";
import { useLoad } from "../shell/useLoad";
import { Button, StatusDot } from "../ui";
import {
  appVersion,
  checkForUpdate,
  countBytes,
  installUpdate,
  NO_BYTES,
  nextUpdate,
  restartApp,
  selfUpdates,
  type UpdateEvent,
  type UpdateState,
} from "./updates";

function UpdateRow() {
  const [state, setState] = useState<UpdateState>({ phase: "idle" });
  const tally = useRef(NO_BYTES);
  const emit = useCallback((event: UpdateEvent) => {
    if (event.kind === "download") tally.current = NO_BYTES;
    if (event.kind === "progress") tally.current = countBytes(tally.current, event.download);
    const counted = tally.current;
    setState((current) => nextUpdate(current, event, counted));
  }, []);
  useEffect(() => {
    void checkForUpdate(emit);
  }, [emit]);
  switch (state.phase) {
    case "idle":
    case "checking":
      return <span className="muted">Checking for updates…</span>;
    case "current":
      return (
        <span className="settings__update">
          <StatusDot tone="ok" label="Up to date" />
          <Button size="sm" variant="ghost" onClick={() => void checkForUpdate(emit)}>Check again</Button>
        </span>
      );
    case "available":
      return (
        <span className="settings__update">
          <span>Update available: {state.version}</span>
          <Button size="sm" variant="primary" onClick={() => void installUpdate(emit)}>Download and install</Button>
        </span>
      );
    case "downloading":
      return <span className="muted">Downloading {state.version}{state.progress === null ? "…" : ` · ${Math.round(state.progress * 100)}%`}</span>;
    case "ready":
      return (
        <span className="settings__update">
          <span>{state.version} is installed</span>
          <Button size="sm" variant="primary" onClick={() => void restartApp()}>Restart</Button>
        </span>
      );
    case "failed":
      return (
        <span className="settings__update">
          <StatusDot tone="error" label="Could not check for updates" />
          <span className="muted settings__update-why">{state.message}</span>
          <Button size="sm" variant="ghost" onClick={() => void checkForUpdate(emit)}>Try again</Button>
        </span>
      );
  }
}

/** Versions of this app and its server, and on the desktop app its updates from GitHub Releases. */
export function About() {
  const desktop = selfUpdates();
  const [version, setVersion] = useState<string | null>(null);
  const health = useLoad(() => api.get<Health>("/healthz"), "about-health");
  useEffect(() => {
    if (desktop) void appVersion().then(setVersion, () => setVersion(null));
  }, [desktop]);
  return (
    <dl className="settings__facts">
      <div className="settings__row">
        <dt>App</dt>
        <dd>{desktop ? `Desktop app ${version ?? ""}` : "Web app, served by the server"}</dd>
      </div>
      {desktop ? (
        <div className="settings__row">
          <dt>Updates</dt>
          <dd><UpdateRow /></dd>
        </div>
      ) : null}
      <div className="settings__row">
        <dt>Server</dt>
        <dd>{health.data ? `Version ${health.data.version}` : health.error ? "Not reachable" : "…"}</dd>
      </div>
      <div className="settings__row">
        <dt>Source</dt>
        <dd>
          <a href="https://github.com/couplet-physical-ai/omegastar-zero" target="_blank" rel="noreferrer">github.com/couplet-physical-ai/omegastar-zero</a> · Apache-2.0
        </dd>
      </div>
    </dl>
  );
}
