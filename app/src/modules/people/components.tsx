import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { useAuthedSrc } from "../../api/useAuthedSrc";
import { Avatar, Button, EmptyState as UiEmptyState, FormDialog, Icon, PageHeader as UiPageHeader, Spinner, StatusDot, useForm } from "../../ui";
import { peopleApi } from "./people-api";
import type { Person } from "./types";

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
  version = 0,
}: {
  id: string;
  name: string;
  size?: "small" | "medium" | "large" | "profile";
  /** Bumped after the photo changed here, so the browser asks for it again. */
  version?: number;
}) {
  const pixels = size === "small" ? 24 : size === "large" ? 40 : size === "profile" ? 72 : 32;
  const src = photoSrc(id, version);
  return <span className={`people-avatar people-avatar--${size}`}><Avatar name={name} src={src} size={pixels} /></span>;
}

/** The URL of the person's photo, as `PersonAvatar` shows it. */
function photoSrc(id: string, version: number): string {
  return peopleApi.photoUrl(id) + (version ? `?v=${version}` : "");
}

/**
 * Whether the person has a photo: `true` once it loads, `false` when there is none, `undefined` while it loads.
 * It asks for the image `PersonAvatar` shows, so the browser answers from its cache.
 */
export function usePhotoShown(id: string, version = 0): boolean | undefined {
  const src = useAuthedSrc(photoSrc(id, version));
  const [result, setResult] = useState<{ src: string; shown: boolean } | null>(null);
  useEffect(() => {
    if (!src) return undefined;
    let live = true;
    const image = new Image();
    image.addEventListener("load", () => {
      if (live) setResult({ src, shown: true });
    });
    image.addEventListener("error", () => {
      if (live) setResult({ src, shown: false });
    });
    image.src = src;
    return () => {
      live = false;
    };
  }, [src]);
  return result !== null && result.src === src ? result.shown : undefined;
}

/** Asks before removing a person's photo (`people.photo_delete`); their initials show again. */
export function RemovePhotoDialog({ person, self, onClose, onRemoved }: { person: Pick<Person, "id" | "name">; self: boolean; onClose: () => void; onRemoved: () => void }) {
  const form = useForm({ formKey: null, initial: {}, onSubmit: () => peopleApi.deletePhoto(person.id), onSuccess: onRemoved });
  return (
    <FormDialog
      danger
      form={form}
      title={self ? "Remove your photo?" : `Remove ${person.name}'s photo?`}
      description="Their initials show in its place. A new photo can be added at any time."
      submit="Remove photo"
      onClose={onClose}
    />
  );
}

export function PersonStatus({ active }: { active: boolean }) {
  return <StatusDot tone={active ? "ok" : "neutral"} label={active ? "Active" : "Inactive"} />;
}

/**
 * The page bar says "People", then the page's own title after a chevron on a page of its own (a profile, the add form).
 * The tabs under the bar name the other pages.
 */
export function PageHeader({
  title,
  description,
  action,
  crumb = false,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  crumb?: boolean;
}) {
  const heading = crumb ? (
    <span className="people-crumbs">
      <PeopleLink to="/people">People</PeopleLink>
      <Icon name="chevronRight" size={12} />
      <span>{title}</span>
    </span>
  ) : (
    <span className="people-crumbs">
      <span>People</span>
      <span className="ui-visually-hidden">: {title}</span>
    </span>
  );
  return <UiPageHeader title={heading} description={description} actions={action} />;
}

export function EmptyState({ title, body, action }: { title: ReactNode; body?: ReactNode; action?: ReactNode }) {
  return <UiEmptyState title={title} body={body} action={action} />;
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
      <Spinner size={16} label={label} />
      <span>{label}</span>
    </div>
  );
}

export function ErrorState({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="people-error-state" role="alert">
      <p>{error}</p>
      <Button className="people-button people-button--secondary" type="button" onClick={retry}>
        Try again
      </Button>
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
