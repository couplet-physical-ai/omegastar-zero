// The update lines above every page.
// Everyone sees "reloading" when the server was updated. Admins see a new server release or a running update.
// The desktop app shows a newer app, or a server newer than the app, with Update now.
// The iPhone app shows a server newer than the app; the organisation ships app builds through TestFlight.
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";

import { isIos } from "../mobile/native";
import { appVersion, desktopUpdates, scheduleDesktopUpdates, selfUpdates } from "../settings/updates";
import { DISMISSED_KEY, runLine, running, type UpdateStatus, updatesApi } from "../settings/server-updates";
import { Button, Spinner } from "../ui";
import { useRouter } from "./router";
import { compareVersions, useServerVersion, watchServerVersion } from "./serverVersion";
import { useSession } from "./session";

/** How often an admin's app asks whether the server found a new release. */
const ADMIN_POLL_MS = 30 * 60_000;
/** How often while an update runs. */
const FOLLOW_MS = 3000;

function Notice({ children, busy = false }: { children: ReactNode; busy?: boolean }) {
  return (
    <div className="update-notice" role="status" aria-live="polite">
      {busy ? <Spinner /> : null}
      {children}
    </div>
  );
}

/** What the admin banner says, or null for nothing. */
export function adminNotice(status: UpdateStatus | null, dismissed: string | null): { text: string; follow: boolean } | null {
  if (!status) return null;
  if (status.run && running(status.run)) return { text: runLine(status.run), follow: true };
  if (!status.available || !status.latest || dismissed === status.latest.version) return null;
  const how = status.installable ? "Update it from Settings, Server." : (status.blocked ?? "It needs the installer.");
  return { text: `Omegastar Zero ${status.latest.version} is available; this server runs ${status.current}. ${how}`, follow: false };
}

function AdminNotice() {
  const { navigate } = useRouter();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => localStorage.getItem(DISMISSED_KEY));
  const notice = adminNotice(status, dismissed);
  const follow = notice?.follow ?? false;
  useEffect(() => {
    let live = true;
    const load = () =>
      updatesApi.status().then(
        (next) => live && setStatus(next),
        () => undefined,
      );
    void load();
    const timer = setInterval(load, follow ? FOLLOW_MS : ADMIN_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [follow]);
  if (!notice || !status) return null;
  const dismiss = () => {
    const version = status.latest?.version ?? "";
    localStorage.setItem(DISMISSED_KEY, version);
    setDismissed(version);
  };
  return (
    <Notice busy={notice.follow}>
      <span className="update-notice__text">{notice.text}</span>
      {notice.follow ? null : (
        <span className="update-notice__actions">
          <Button size="sm" variant="primary" onClick={() => navigate("/settings/server")}>
            Open Updates
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss}>
            Not now
          </Button>
        </span>
      )}
    </Notice>
  );
}

/** What the desktop banner says, or null: a newer app, or a server newer than this app. */
export function desktopNotice(app: string | null, server: string | null, found: string | null): string | null {
  const behind = app && server ? (compareVersions(app, server) ?? 0) < 0 : false;
  if (behind) return `The server runs Omegastar Zero ${server}; this app is ${app}. Update the app to match.`;
  if (found) return `Omegastar Zero ${found} is available for this app.`;
  return null;
}

function DesktopNotice() {
  const state = useSyncExternalStore(desktopUpdates.subscribe, desktopUpdates.get, desktopUpdates.get);
  const { server } = useServerVersion();
  const [app, setApp] = useState<string | null>(null);
  const [hidden, setHidden] = useState<string | null>(null);
  useEffect(() => {
    scheduleDesktopUpdates();
    void appVersion().then(setApp, () => setApp(null));
  }, []);
  useEffect(() => {
    if (app && server && (compareVersions(app, server) ?? 0) < 0) void desktopUpdates.check();
  }, [app, server]);
  const found = state.phase === "available" || state.phase === "ready" ? state.version : null;
  const text = desktopNotice(app, server, found);
  if (state.phase === "downloading") {
    const percent = state.progress === null ? "" : ` ${Math.round(state.progress * 100)}%`;
    return <Notice busy>Downloading Omegastar Zero {state.version}…{percent}</Notice>;
  }
  if (!text || hidden === text) return null;
  const failed = state.phase === "failed" ? state.message : null;
  const waiting = !found && state.phase === "current";
  return (
    <Notice>
      <span className="update-notice__text">
        {text}
        {waiting ? " The app update is not published yet; it is checked again every few hours." : ""}
        {failed ? ` ${failed}` : ""}
      </span>
      <span className="update-notice__actions">
        <Button size="sm" variant="primary" busy={state.phase === "checking"} onClick={() => void desktopUpdates.updateNow()}>
          {state.phase === "ready" ? "Restart" : "Update now"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setHidden(text)}>
          Not now
        </Button>
      </span>
    </Notice>
  );
}

/** What the iPhone app says when the server is newer than the app, or null. */
export function phoneAppNotice(app: string | null, server: string | null): string | null {
  const behind = app && server ? (compareVersions(app, server) ?? 0) < 0 : false;
  return behind ? `The server runs Omegastar Zero ${server}; this app is ${app}. Install the newer app from TestFlight, or ask your admin for it.` : null;
}

function PhoneAppNotice() {
  const { server } = useServerVersion();
  const [app, setApp] = useState<string | null>(null);
  const [hidden, setHidden] = useState<string | null>(null);
  useEffect(() => {
    void appVersion().then(setApp, () => setApp(null));
  }, []);
  const text = phoneAppNotice(app, server);
  if (!text || hidden === text) return null;
  return (
    <Notice>
      <span className="update-notice__text">{text}</span>
      <span className="update-notice__actions">
        <Button size="sm" variant="ghost" onClick={() => setHidden(text)}>
          Not now
        </Button>
      </span>
    </Notice>
  );
}

/** Every update line of the shell. */
export function UpdateNotices() {
  const { isAdmin } = useSession();
  const { reloading, server } = useServerVersion();
  useEffect(() => watchServerVersion(), []);
  if (reloading) {
    return (
      <Notice busy>
        {reloading.kind === "updated" ? "Omegastar Zero was updated, reloading…" : "This page is older than the server, reloading…"}
      </Notice>
    );
  }
  return (
    <>
      {isAdmin ? <AdminNotice key={server ?? ""} /> : null}
      {selfUpdates() ? <DesktopNotice /> : null}
      {isIos() ? <PhoneAppNotice /> : null}
    </>
  );
}
