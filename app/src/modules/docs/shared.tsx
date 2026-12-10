import { api } from "../../api/client";
import { Avatar, Button, Spinner } from "../../ui";
import type { PersonRef } from "./types";

export function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : "The request could not be completed.";
}

/** On a phone the page tree sits folded above the page; this button opens it. Hidden on wider screens. */
export function TreeToggle({ open, onToggle }: { open: boolean; onToggle: (open: boolean) => void }) {
  return <Button size="sm" className="docs-sidebar__toggle" aria-expanded={open} onClick={() => onToggle(!open)}>{open ? "Hide pages" : "Pages"}</Button>;
}

export function LoadingState({ label = "Loading documents" }: { label?: string }) {
  return <div className="docs-loading"><Spinner label={label} /><span>{label}</span></div>;
}

export function authorName(person?: PersonRef | null): string {
  return person?.name || person?.email || "Unknown person";
}

export function Author({ person, size = 20 }: { person?: PersonRef | null; size?: number }) {
  const name = authorName(person);
  return <span className="docs-author"><Avatar name={name} src={person ? api.url(`/api/v1/people/${encodeURIComponent(person.id)}/photo`) : null} size={size} /><span>{name}</span></span>;
}

export function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Unknown date";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function ago(value: string): string {
  const at = new Date(value).getTime();
  if (!Number.isFinite(at)) return "Recently";
  const days = Math.max(0, Math.floor((Date.now() - at) / 86_400_000));
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return formatDate(value);
}
