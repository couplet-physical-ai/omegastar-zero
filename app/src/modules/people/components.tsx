import { createContext, useContext, useState, type ReactNode } from "react";

import { peopleApi } from "./people-api";
import { initials } from "./types";

export type Navigate = (path: string) => void;

const Navigation = createContext<Navigate>((path) => {
  window.location.assign(path);
});

export function NavigationProvider({ navigate, children }: { navigate: Navigate; children: ReactNode }) {
  return <Navigation.Provider value={navigate}>{children}</Navigation.Provider>;
}

export function usePeopleNavigate(): Navigate {
  return useContext(Navigation);
}

export function PeopleLink({
  to,
  children,
  className,
  onNavigate,
  "aria-current": ariaCurrent,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  onNavigate?: () => void;
  "aria-current"?: "page" | "true";
}) {
  const navigate = useContext(Navigation);
  return (
    <a
      href={to}
      className={className}
      aria-current={ariaCurrent}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(to);
        onNavigate?.();
      }}
    >
      {children}
    </a>
  );
}

export function PersonAvatar({
  id,
  name,
  size = "medium",
}: {
  id: string;
  name: string;
  size?: "small" | "medium" | "large" | "profile";
}) {
  const [failedId, setFailedId] = useState<string | null>(null);
  const unavailable = failedId === id;
  const src = peopleApi.photoUrl(id);
  return (
    <span className={`people-avatar people-avatar--${size}`} role="img" aria-label={name}>
      {!unavailable ? <img src={src} alt="" onError={() => setFailedId(id)} /> : null}
      {unavailable ? <span aria-hidden="true">{initials(name)}</span> : null}
    </span>
  );
}

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className="people-page-header">
      <div>
        <h1>{title}</h1>
        {description ? <p>{description}</p> : null}
      </div>
      {action ? <div className="people-header-action">{action}</div> : null}
    </header>
  );
}

export function SectionTitle({ title, count }: { title: string; count?: number }) {
  return (
    <div className="people-section-title">
      <h2>{title}</h2>
      {count !== undefined ? <span className="people-count">{count}</span> : null}
    </div>
  );
}

export function Message({
  kind = "info",
  children,
  action,
}: {
  kind?: "info" | "error" | "success";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={`people-message people-message--${kind}`} role={kind === "error" ? "alert" : "status"}>
      <span>{children}</span>
      {action}
    </div>
  );
}

export function Loading({ label = "Loading people…" }: { label?: string }) {
  return (
    <div className="people-loading" role="status" aria-live="polite">
      <span className="people-spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function ErrorState({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="people-error-state" role="alert">
      <p>{error}</p>
      <button className="people-button people-button--secondary" type="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

export function formatLocalTime(timezone?: string | null, date = new Date()): string | null {
  if (!timezone) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      timeZone: timezone,
    }).format(date);
  } catch {
    return null;
  }
}
