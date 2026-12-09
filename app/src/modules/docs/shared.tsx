import { Spinner } from "../../ui";

export function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : "The request could not be completed.";
}

export function LoadingState({ label = "Loading documents" }: { label?: string }) {
  return <div className="docs-loading"><Spinner label={label} /><span>{label}</span></div>;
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
