import type { Tone } from "../../ui";
import type { DocumentStatus, FieldType, RecipientStatus, Role } from "./types";

export const locale = (): string | undefined => (typeof navigator === "undefined" ? undefined : navigator.language || undefined);

export const DOCUMENT_STATUSES: readonly DocumentStatus[] = ["draft", "pending", "completed", "declined", "voided"];

export const DOCUMENT_STATUS: Record<DocumentStatus, { label: string; plural: string; tone: Tone }> = {
  draft: { label: "Draft", plural: "Drafts", tone: "neutral" },
  pending: { label: "Out for signature", plural: "Pending", tone: "info" },
  completed: { label: "Completed", plural: "Completed", tone: "ok" },
  declined: { label: "Declined", plural: "Declined", tone: "error" },
  voided: { label: "Voided", plural: "Voided", tone: "neutral" },
};

export const RECIPIENT_STATUS: Record<RecipientStatus, { label: string; tone: Tone }> = {
  draft: { label: "Not sent", tone: "neutral" },
  waiting: { label: "Waiting", tone: "neutral" },
  sent: { label: "Sent", tone: "info" },
  viewed: { label: "Viewed", tone: "warn" },
  signed: { label: "Signed", tone: "ok" },
  declined: { label: "Declined", tone: "error" },
};

/** A recipient's status in words: `waiting` means a copy at completion for cc, a later turn for everyone else. */
export function recipientStatus(status: RecipientStatus, role: Role): { label: string; tone: Tone } {
  if (status === "waiting") return { label: role === "cc" ? "Gets a copy when complete" : "Waiting for earlier signers", tone: "neutral" };
  return RECIPIENT_STATUS[status];
}

export const ROLES: readonly Role[] = ["signer", "approver", "viewer", "cc"];

export const ROLE_LABEL: Record<Role, string> = {
  signer: "Signer",
  approver: "Approver",
  viewer: "Viewer",
  cc: "Gets a copy",
};

/** What a recipient with a role does, in a few words. */
export const ROLE_DONE: Record<Role, string> = {
  signer: "signed",
  approver: "approved",
  viewer: "viewed",
  cc: "copied",
};

export const FIELD_TYPES: readonly FieldType[] = ["signature", "initials", "name", "email", "date", "text", "number", "checkbox", "radio", "dropdown"];

export const FIELD_LABEL: Record<FieldType, string> = {
  signature: "Signature",
  initials: "Initials",
  name: "Name",
  email: "Email",
  date: "Date",
  text: "Text",
  number: "Number",
  checkbox: "Checkbox",
  radio: "Radio",
  dropdown: "Dropdown",
};

/** The size a new field takes, in percent of the page width and height. */
export const FIELD_SIZE: Record<FieldType, { width: number; height: number }> = {
  signature: { width: 24, height: 6 },
  initials: { width: 10, height: 5 },
  name: { width: 22, height: 3.5 },
  email: { width: 26, height: 3.5 },
  date: { width: 14, height: 3.5 },
  text: { width: 24, height: 3.5 },
  number: { width: 12, height: 3.5 },
  checkbox: { width: 14, height: 6 },
  radio: { width: 14, height: 6 },
  dropdown: { width: 18, height: 3.5 },
};

export const hasOptions = (type: FieldType): boolean => type === "radio" || type === "dropdown" || type === "checkbox";

/** Roles that open the document and can own fields. */
export const fillsFields = (role: Role): boolean => role === "signer" || role === "approver";

export function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(locale(), { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale(), { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "just now", "5 min ago", "3 h ago", or the date past a week. */
export function formatWhen(value: string | null | undefined, now = new Date()): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const minutes = Math.round((now.getTime() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return formatDate(value);
}

/** "in 6 days", "in 3 hours", "2 days ago": the distance from `now`, in the person's language. */
export function formatRelative(value: string, now = Date.now()): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const seconds = (at - now) / 1000;
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  const format = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size || unit === "minute") return format.format(Math.round(seconds / size), unit);
  }
  return format.format(0, "minute");
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Number of recipient colours; `sign.css` defines `.sign-rc-0` to `.sign-rc-<n-1>`. */
export const RECIPIENT_COLORS = 8;
export const colorClass = (index: number): string => `sign-rc-${((index % RECIPIENT_COLORS) + RECIPIENT_COLORS) % RECIPIENT_COLORS}`;
