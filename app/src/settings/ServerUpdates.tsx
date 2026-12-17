// Settings › Server › Updates: the version this server runs, and the latest release with its notes.
// When it was checked, Check now and Update now, how often to check, and automatic installs in a maintenance window.
// While an update runs, the group follows it through the restart.
// The page reloads itself when the new version answers (serverVersion.ts).
import { type ReactNode, useEffect, useState } from "react";

import { errorText } from "../setup/screens";
import { useLoad } from "../shell/useLoad";
import { Button, Dialog, GroupHeader, Input, Select, Spinner, StatusDot, Switch } from "../ui";
import {
  formatWhen,
  intervalChange,
  intervalOptions,
  latestLine,
  running,
  runLine,
  type UpdateSettings,
  type UpdateStatus,
  updatesApi,
  validWindow,
} from "./server-updates";

/** How often the group looks while an update runs. */
const FOLLOW_MS = 2000;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="settings__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function ConfirmUpdate({ status, onClose, onStarted }: { status: UpdateStatus; onClose: () => void; onStarted: (next: UpdateStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const version = status.latest?.version ?? "";
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      onStarted(await updatesApi.apply(version));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Update the server to ${version}?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void start()} busy={busy}>
            Update now
          </Button>
        </>
      }
    >
      <p>
        The server downloads {version}, checks it, and restarts. Open apps lose the connection for about a minute and reload on their own; drafts stay.
      </p>
      <p>If {version} does not start within two minutes, the server goes back to {status.current} by itself.</p>
      {error ? <p className="server__error" role="alert">{error}</p> : null}
    </Dialog>
  );
}

function SettingsRows({ settings, onSaved }: { settings: UpdateSettings; onSaved: (next: UpdateSettings) => void }) {
  const [start, setStart] = useState(settings.window);
  const [error, setError] = useState<string | null>(null);
  const save = async (change: Partial<UpdateSettings>) => {
    setError(null);
    try {
      onSaved(await updatesApi.settings(change));
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  const saveWindow = () => {
    const valid = validWindow(start);
    if (!valid) {
      setError("Give the window's start as HH:MM, such as 03:00.");
      return;
    }
    if (valid !== settings.window) void save({ window: valid });
  };
  return (
    <>
      <Row label="Check for updates">
        <Select
          aria-label="Check for updates"
          value={settings.check ? String(settings.check_every_hours) : "off"}
          options={intervalOptions(settings)}
          onChange={(value) => void save(intervalChange(value))}
        />
      </Row>
      <Row label="Install updates automatically">
        <span className="server__updates-auto">
          <Switch label="Install updates automatically" checked={settings.auto_install} onChange={(on) => void save({ auto_install: on })} />
          <span className="muted">{settings.auto_install ? "In the maintenance window" : "Off: an admin clicks Update now"}</span>
        </span>
      </Row>
      {settings.auto_install ? (
        <Row label="Maintenance window">
          <span className="server__updates-auto">
            <Input
              aria-label="Maintenance window start"
              className="server__updates-window"
              value={start}
              inputMode="numeric"
              placeholder="03:00"
              onChange={(event) => setStart(event.target.value)}
              onBlur={saveWindow}
              onKeyDown={(event) => {
                if (event.key === "Enter") saveWindow();
              }}
            />
            <span className="muted">Updates start within the hour after this time, the server's local time.</span>
          </span>
        </Row>
      ) : null}
      {error ? (
        <p className="server__error server__error--row" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/** The Updates group of Settings › Server. */
export function ServerUpdates() {
  const loaded = useLoad(updatesApi.status, "server-updates");
  const [fresh, setStatus] = useState<UpdateStatus | null>(null);
  const status = fresh ?? loaded.data ?? null;
  const [checking, setChecking] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  const following = running(status?.run);
  useEffect(() => {
    if (!following) return undefined;
    let live = true;
    const timer = setInterval(() => {
      updatesApi.status().then(
        (next) => {
          if (!live) return;
          setAway(false);
          setStatus(next);
        },
        () => live && setAway(true),
      );
    }, FOLLOW_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [following]);
  if (!status) {
    if (loaded.error?.status === 404 || loaded.error?.status === 405) return null;
    return loaded.error ? (
      <section className="settings__group" aria-labelledby="server-updates-title" id="updates">
        <GroupHeader label={<span id="server-updates-title">Updates</span>} />
        <p className="settings__group-empty">{errorText(loaded.error)}</p>
      </section>
    ) : (
      <Spinner />
    );
  }
  const checkNow = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      setStatus(await updatesApi.check());
    } catch (failure) {
      setCheckError(errorText(failure));
    } finally {
      setChecking(false);
    }
  };
  const latest = latestLine(status);
  const run = status.run;
  return (
    <section className="settings__group" aria-labelledby="server-updates-title" id="updates">
      <GroupHeader
        label={<span id="server-updates-title">Updates</span>}
        action={
          <span className="server__actions">
            <Button size="sm" variant="ghost" onClick={() => void checkNow()} busy={checking} disabled={following}>
              Check now
            </Button>
            <Button size="sm" variant="primary" onClick={() => setConfirm(true)} disabled={!status.installable || following}>
              Update now
            </Button>
          </span>
        }
      />
      <dl className="server__facts">
        <Row label="This server">
          <span className="server__mono">{status.current}</span>
        </Row>
        <Row label="Latest release">
          <span className="server__updates-latest">
            {status.latest ? <span className="server__mono">{status.latest.version}</span> : null}
            <StatusDot tone={latest.tone} label={latest.label} />
            {status.latest?.published_at ? <span className="muted">published {formatWhen(status.latest.published_at)}</span> : null}
          </span>
        </Row>
        {status.blocked ? (
          <Row label="Why not here">
            <span>{status.blocked}</span>
          </Row>
        ) : null}
        {status.latest && status.available ? (
          <Row label="Release notes">
            <div className="server__updates-notes">
              {status.latest.notes ? <p>{status.latest.notes}</p> : null}
              {status.latest.notes_url ? (
                <a href={status.latest.notes_url} target="_blank" rel="noreferrer">
                  Read the release notes
                </a>
              ) : null}
            </div>
          </Row>
        ) : null}
        <Row label="Last checked">
          <span>
            {formatWhen(status.checked_at)}
            {status.next_check ? <span className="muted"> · next {formatWhen(status.next_check)}</span> : null}
            <span className="muted"> · from {status.source}</span>
          </span>
        </Row>
        {status.check_error || checkError ? (
          <Row label="Last check">
            <span className="server__error">{checkError ?? status.check_error}</span>
          </Row>
        ) : null}
        {run ? (
          <Row label={following ? "Updating" : "Last update"}>
            <span className="server__updates-run" role="status" aria-live="polite">
              {following ? <Spinner /> : null}
              <span>{away && following ? "Restarting… the page reconnects on its own." : runLine(run)}</span>
              {!following ? <span className="muted">{formatWhen(run.finished_at ?? run.started_at)}</span> : null}
            </span>
          </Row>
        ) : null}
        <SettingsRows key={status.settings.window} settings={status.settings} onSaved={(settings) => setStatus({ ...status, settings })} />
      </dl>
      {confirm ? (
        <ConfirmUpdate
          status={status}
          onClose={() => setConfirm(false)}
          onStarted={(next) => {
            setConfirm(false);
            setStatus(next);
          }}
        />
      ) : null}
    </section>
  );
}
