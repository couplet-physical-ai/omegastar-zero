// Calendar maths on `YYYY-MM-DD` day strings in local time (no UTC drift), for `//`, the picker and its keys.
import { parseIsoDate } from "../../../views/inline";

const pad = (n: number) => String(n).padStart(2, "0");

export const toIso = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayIso = (now = new Date()): string => toIso(now);
export const isIso = (s: unknown): s is string => typeof s === "string" && parseIsoDate(s) !== null;

const day = (iso: string): Date => parseIsoDate(iso) ?? new Date();

export function addDays(iso: string, n: number): string {
  const d = day(iso);
  return toIso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
}

/** Same day `n` months later, clamped to the month's last day (Jan 31 + 1 = Feb 28). */
export function addMonths(iso: string, n: number): string {
  const d = day(iso);
  const last = new Date(d.getFullYear(), d.getMonth() + n + 1, 0).getDate();
  return toIso(new Date(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), last)));
}

export const sameMonth = (a: string, b: string): boolean => a.slice(0, 7) === b.slice(0, 7);

/** First day of the week for the viewer's locale (0 = Sunday), from Intl week info where the engine has it. */
export function weekStartOf(locale?: string): number {
  try {
    const loc = new Intl.Locale(locale ?? navigator.language) as Intl.Locale & { getWeekInfo?(): { firstDay: number }; weekInfo?: { firstDay: number } };
    const first = (loc.getWeekInfo?.() ?? loc.weekInfo)?.firstDay;
    return typeof first === "number" ? first % 7 : 0;
  } catch {
    return 0;
  }
}

export function startOfWeek(iso: string, weekStart: number): string {
  return addDays(iso, -((day(iso).getDay() - weekStart + 7) % 7));
}

/** Six weeks covering the month of `iso`, starting on `weekStart`. */
export function monthGrid(iso: string, weekStart: number): string[] {
  const d = day(iso);
  const first = startOfWeek(toIso(new Date(d.getFullYear(), d.getMonth(), 1)), weekStart);
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

const MOVES: Record<string, (iso: string, shift: boolean, weekStart: number) => string> = {
  ArrowLeft: (iso) => addDays(iso, -1),
  ArrowRight: (iso) => addDays(iso, 1),
  ArrowUp: (iso) => addDays(iso, -7),
  ArrowDown: (iso) => addDays(iso, 7),
  PageUp: (iso, shift) => addMonths(iso, shift ? -12 : -1),
  PageDown: (iso, shift) => addMonths(iso, shift ? 12 : 1),
  Home: (iso, _s, ws) => startOfWeek(iso, ws),
  End: (iso, _s, ws) => addDays(startOfWeek(iso, ws), 6),
};

/** The day a calendar key moves to (arrows, PageUp/PageDown, Shift = a year, Home/End), or null for other keys. */
export function moveDay(key: string, iso: string, shift: boolean, weekStart: number, homeEnd = true): string | null {
  const move = MOVES[key];
  if (!move || (!homeEnd && (key === "Home" || key === "End"))) return null;
  if (shift && key.startsWith("Arrow")) return null;
  return move(iso, shift, weekStart);
}
