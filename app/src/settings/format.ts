/** A short local date such as "Dec 9, 2026", or `fallback` when the value is missing or unreadable. */
export function formatDate(value: string | null | undefined, fallback = "—"): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
