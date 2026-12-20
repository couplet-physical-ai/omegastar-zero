import type { Money } from "./types";

// Amounts travel as decimal strings. Display goes through Intl with the string itself, so no amount
// ever passes through a binary float; sums and line amounts use scaled BigInt.

const moneyFormats = new Map<string, Intl.NumberFormat>();

function moneyFormat(currency: string, locale?: string): Intl.NumberFormat | null {
  const key = `${locale ?? ""}|${currency}`;
  let format = moneyFormats.get(key);
  if (!format) {
    try {
      format = new Intl.NumberFormat(locale, { style: "currency", currency });
    } catch {
      return null;
    }
    moneyFormats.set(key, format);
  }
  return format;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

/** `22680.00 USD` as `$22,680.00` in the person's locale; an unknown currency code keeps its code. */
export function formatMoney(money: Money | null | undefined, locale?: string): string {
  if (!money) return "";
  if (!DECIMAL.test(money.amount)) return `${money.amount} ${money.currency}`.trim();
  const format = moneyFormat(money.currency, locale);
  if (!format) return `${formatDecimal(money.amount, locale)} ${money.currency}`;
  return format.format(money.amount as Intl.StringNumericLiteral);
}

/** A decimal string with the locale's grouping, keeping every digit it has. */
export function formatDecimal(amount: string, locale?: string): string {
  if (!DECIMAL.test(amount)) return amount;
  const places = amount.split(".")[1]?.length ?? 0;
  return new Intl.NumberFormat(locale, { minimumFractionDigits: places, maximumFractionDigits: places }).format(
    amount as Intl.StringNumericLiteral,
  );
}

export function formatNumber(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);
}

/** How many decimals the currency uses, as 2 for USD and 0 for JPY. */
export function currencyDigits(currency: string): number {
  return moneyFormat(currency, "en")?.resolvedOptions().maximumFractionDigits ?? 2;
}

function separators(locale?: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  return {
    group: parts.find((part) => part.type === "group")?.value ?? ",",
    decimal: parts.find((part) => part.type === "decimal")?.value ?? ".",
  };
}

/**
 * What someone typed as an amount or quantity, as a dot decimal string, or null when it is not a number.
 * Reads the locale's own separators (`1.234,5` in German).
 * A group separator must be followed by three digits, so `1,25` in English is refused rather than read as 125.
 * Where the decimal mark is a comma, a lone dot with one or two digits after it (`12.5`) still reads as a decimal.
 */
export function parseDecimal(input: string, locale?: string): string | null {
  const { group, decimal } = separators(locale);
  let text = input.trim().replace(/[\s\u00a0\u202f']/g, "");
  if (!text) return null;
  const dotDecimal = decimal !== "." && !text.includes(decimal) && /^-?\d*\.\d{1,2}$/.test(text);
  if (!dotDecimal) {
    const [whole = "", ...rest] = text.split(decimal);
    if (rest.length > 1) return null;
    const groups = /\s/.test(group) ? [whole] : whole.split(group);
    if (groups.slice(1).some((part) => part.length !== 3)) return null;
    text = groups.join("") + (rest.length ? `.${rest[0]}` : "");
  }
  if (text.startsWith(".")) text = `0${text}`;
  if (text.startsWith("-.")) text = `-0${text.slice(1)}`;
  if (text.endsWith(".")) text = text.slice(0, -1);
  return DECIMAL.test(text) ? text : null;
}

export function decimalPlaces(decimal: string): number {
  return decimal.split(".")[1]?.length ?? 0;
}

function toUnits(decimal: string, scale: number): bigint {
  const negative = decimal.startsWith("-");
  const [whole = "0", fraction = ""] = decimal.replace("-", "").split(".");
  const units = BigInt(whole + fraction.padEnd(scale, "0").slice(0, scale));
  return negative ? -units : units;
}

function fromUnits(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  return `${negative ? "-" : ""}${whole}${scale ? `.${fraction}` : ""}`;
}

/** `qty × rate` rounded half up to `digits` decimals, as a decimal string. */
export function lineAmount(qty: string, rate: string, digits = 2): string {
  if (!DECIMAL.test(qty) || !DECIMAL.test(rate)) return fromUnits(0n, digits);
  const qtyScale = decimalPlaces(qty);
  const rateScale = decimalPlaces(rate);
  const product = toUnits(qty, qtyScale) * toUnits(rate, rateScale);
  const shift = qtyScale + rateScale - digits;
  if (shift <= 0) return fromUnits(product * 10n ** BigInt(-shift), digits);
  const divisor = 10n ** BigInt(shift);
  const half = divisor / 2n;
  const rounded = product >= 0n ? (product + half) / divisor : (product - half) / divisor;
  return fromUnits(rounded, digits);
}

/** The sum of decimal strings at `digits` decimals. */
export function sumDecimals(values: readonly string[], digits = 2): string {
  let total = 0n;
  for (const value of values) if (DECIMAL.test(value)) total += toUnits(value, digits);
  return fromUnits(total, digits);
}

/** Compares two decimal strings: negative, zero or positive. */
export function compareDecimals(a: string, b: string): number {
  const scale = Math.max(decimalPlaces(a), decimalPlaces(b));
  const diff = toUnits(a, scale) - toUnits(b, scale);
  return diff === 0n ? 0 : diff < 0n ? -1 : 1;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function utcDate(date: string): Date | null {
  const match = DATE.exec(date);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

/** A calendar date as `Jan 15`, with the year when it is not `today`'s year. */
export function formatDate(date: string | null | undefined, locale?: string, today = todayDate()): string {
  if (!date) return "";
  const value = utcDate(date);
  if (!value) return date;
  const sameYear = date.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric", timeZone: "UTC" }).format(value);
}

/** A moment with its time where the person is, as `Dec 1, 3:04 PM`, with the year when it is not `now`'s year. */
export function formatDateTime(time: string | null | undefined, locale?: string, now = new Date()): string {
  if (!time) return "";
  const value = new Date(time);
  if (Number.isNaN(value.getTime())) return time;
  const sameYear = value.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(value);
}

/** A calendar date in full, as `Jan 15, 2027`. */
export function formatLongDate(date: string | null | undefined, locale?: string): string {
  if (!date) return "";
  const value = utcDate(date);
  if (!value) return date;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(value);
}

/**
 * When something happened, the same words in every module: `just now`, `5 min ago`, `3 h ago`,
 * `yesterday`, else the date as `formatDate` writes it.
 */
export function formatAgo(time: string | null | undefined, locale?: string, now = new Date()): string {
  if (!time) return "";
  const value = new Date(time);
  if (Number.isNaN(value.getTime())) return time;
  const elapsed = now.getTime() - value.getTime();
  if (Math.abs(elapsed) < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes > 0 && minutes < 60) return `${minutes} min ago`;
  if (minutes > 0 && minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  const day = localDate(value);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day === localDate(yesterday)) return "yesterday";
  return formatDate(day, locale, localDate(now));
}

/** A moment as `formatAgo` writes it. */
export function formatWhen(time: string | null | undefined, locale?: string, now = new Date()): string {
  return formatAgo(time, locale, now);
}

const pad = (n: number) => String(n).padStart(2, "0");

function localDate(value: Date): string {
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** Today's calendar date where the person is. */
export function todayDate(now = new Date()): string {
  return localDate(now);
}

export function addDays(date: string, days: number): string {
  const value = utcDate(date);
  if (!value) return date;
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function endOfMonth(date: string): string {
  const value = utcDate(date);
  if (!value) return date;
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}
