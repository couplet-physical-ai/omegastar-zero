import { useEffect, useState, useSyncExternalStore } from "react";

import { api } from "../api/client";
import { inTauri } from "../api/tauri";
import type { Health } from "../host";
import { isIos } from "../mobile/native";
import { useLoad } from "../shell/useLoad";
import { Button, StatusDot } from "../ui";
import { appVersion, desktopUpdates, restartApp, selfUpdates } from "./updates";

function UpdateRow() {
  const state = useSyncExternalStore(desktopUpdates.subscribe, desktopUpdates.get, desktopUpdates.get);
  useEffect(() => {
    void desktopUpdates.check();
  }, []);
  switch (state.phase) {
    case "idle":
    case "checking":
      return <span className="muted">Checking for updates…</span>;
    case "current":
      return (
        <span className="settings__update">
          <StatusDot tone="ok" label="Up to date" />
          <Button size="sm" variant="ghost" onClick={() => void desktopUpdates.check()}>Check now</Button>
        </span>
      );
    case "available":
      return (
        <span className="settings__update">
          <span>Update available: {state.version}</span>
          <Button size="sm" variant="primary" onClick={() => void desktopUpdates.updateNow()}>Update now</Button>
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
          <Button size="sm" variant="ghost" onClick={() => void desktopUpdates.check()}>Try again</Button>
        </span>
      );
  }
}

/** Which app this is, with its own version: the desktop and iPhone apps carry their web app inside. */
export function appLine(desktop: boolean, iphone: boolean, version: string | null): string {
  if (desktop) return `Desktop app ${version ?? ""}`.trim();
  if (iphone) return `iPhone app ${version ?? ""}`.trim();
  return "Web app, served by the server";
}

/** Versions of this app and its server, and on the desktop app its updates from GitHub Releases. */
export function About() {
  const desktop = selfUpdates();
  const native = inTauri();
  const [version, setVersion] = useState<string | null>(null);
  const health = useLoad(() => api.get<Health>("/healthz"), "about-health");
  useEffect(() => {
    if (native) void appVersion().then(setVersion, () => setVersion(null));
  }, [native]);
  return (
    <dl className="settings__facts">
      <div className="settings__row">
        <dt>App</dt>
        <dd>{appLine(desktop, native && isIos(), version)}</dd>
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
