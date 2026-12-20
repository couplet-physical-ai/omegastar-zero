import { describe, expect, it } from "vitest";

import {
  addDays,
  compareDecimals,
  currencyDigits,
  endOfMonth,
  formatAgo,
  formatDate,
  formatDateTime,
  formatDecimal,
  formatMoney,
  formatWhen,
  lineAmount,
  parseDecimal,
  sumDecimals,
  todayDate,
} from "./format";

const nbsp = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

describe("formatMoney", () => {
  it("formats the decimal string in the locale without losing digits", () => {
    expect(formatMoney({ amount: "22680.00", currency: "USD" }, "en-US")).toBe("$22,680.00");
    expect(nbsp(formatMoney({ amount: "22680.5", currency: "EUR" }, "de-DE"))).toBe("22.680,50 €");
    expect(formatMoney({ amount: "90071992547409.93", currency: "USD" }, "en-US")).toBe("$90,071,992,547,409.93");
    expect(formatMoney({ amount: "-14832.00", currency: "USD" }, "en-US")).toBe("-$14,832.00");
  });

  it("keeps unknown currencies and odd amounts readable", () => {
    expect(formatMoney({ amount: "12.50", currency: "NOPE1" }, "en-US")).toBe("12.50 NOPE1");
    expect(formatMoney({ amount: "n/a", currency: "USD" }, "en-US")).toBe("n/a USD");
    expect(formatMoney(null)).toBe("");
  });

  it("knows how many decimals a currency has", () => {
    expect(currencyDigits("USD")).toBe(2);
    expect(currencyDigits("JPY")).toBe(0);
    expect(formatMoney({ amount: "1500", currency: "JPY" }, "en-US")).toBe("¥1,500");
  });
});

describe("formatDecimal", () => {
  it("groups digits and keeps the given decimals", () => {
    expect(formatDecimal("1890.00", "en-US")).toBe("1,890.00");
    expect(formatDecimal("1890.125", "de-DE")).toBe("1.890,125");
    expect(formatDecimal("x", "en-US")).toBe("x");
  });
});

describe("parseDecimal", () => {
  it("reads what people type in their locale", () => {
    expect(parseDecimal("1,890.00", "en-US")).toBe("1890.00");
    expect(parseDecimal(" 22680 ", "en-US")).toBe("22680");
    expect(parseDecimal(".5", "en-US")).toBe("0.5");
    expect(parseDecimal("-.5", "en-US")).toBe("-0.5");
    expect(parseDecimal("12.", "en-US")).toBe("12");
    expect(parseDecimal("1.890,25", "de-DE")).toBe("1890.25");
    expect(parseDecimal("12,5", "de-DE")).toBe("12.5");
    expect(parseDecimal("12.5", "de-DE")).toBe("12.5");
    expect(parseDecimal("1 890,25", "fr-FR")).toBe("1890.25");
  });

  it("refuses text that is not a number rather than guessing", () => {
    expect(parseDecimal("", "en-US")).toBeNull();
    expect(parseDecimal("abc", "en-US")).toBeNull();
    expect(parseDecimal("1,25", "en-US")).toBeNull();
    expect(parseDecimal("1.2.3", "en-US")).toBeNull();
    expect(parseDecimal("1,2,3", "de-DE")).toBeNull();
  });
});

describe("decimal arithmetic", () => {
  it("multiplies quantity by rate and rounds half up", () => {
    expect(lineAmount("12", "1890.00")).toBe("22680.00");
    expect(lineAmount("3", "0.335")).toBe("1.01");
    expect(lineAmount("1.5", "0.333")).toBe("0.50");
    expect(lineAmount("-1", "0.005")).toBe("-0.01");
    expect(lineAmount("2", "3", 0)).toBe("6");
    expect(lineAmount("0.1", "0.2")).toBe("0.02");
    expect(lineAmount("x", "1")).toBe("0.00");
  });

  it("adds and compares without floats", () => {
    expect(sumDecimals(["0.10", "0.20", "x"])).toBe("0.30");
    expect(sumDecimals(["22680.00", "-22680"])).toBe("0.00");
    expect(sumDecimals(["1", "2.5"], 0)).toBe("3");
    expect(compareDecimals("10.0", "9.99")).toBe(1);
    expect(compareDecimals("0", "0.00")).toBe(0);
    expect(compareDecimals("-1", "0")).toBe(-1);
  });
});

describe("dates", () => {
  it("shows the year only when it differs from today's", () => {
    expect(formatDate("2026-01-15", "en-US", "2026-12-16")).toBe("Jan 15");
    expect(formatDate("2027-01-15", "en-US", "2026-12-16")).toBe("Jan 15, 2027");
    expect(formatDate("bad", "en-US")).toBe("bad");
    expect(formatDate(null)).toBe("");
  });

  it("shows date and time with the year only outside the current year", () => {
    const now = new Date(2026, 11, 16, 12, 0);
    expect(nbsp(formatDateTime(new Date(2026, 11, 1, 15, 4).toISOString(), "en-US", now))).toBe("Dec 1, 3:04 PM");
    expect(nbsp(formatDateTime(new Date(2025, 11, 1, 15, 4).toISOString(), "en-US", now))).toBe("Dec 1, 2025, 3:04 PM");
    expect(formatDateTime("bad", "en-US", now)).toBe("bad");
    expect(formatDateTime(null)).toBe("");
  });

  it("moves calendar dates without time zone drift", () => {
    expect(addDays("2026-12-16", 30)).toBe("2027-01-15");
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(endOfMonth("2026-02-10")).toBe("2026-02-28");
    expect(endOfMonth("2024-02-10")).toBe("2024-02-29");
    expect(todayDate(new Date(2026, 11, 16, 23, 59))).toBe("2026-12-16");
  });

  it("writes recent moments with the shared wording", () => {
    const now = new Date(2026, 11, 16, 12, 0);
    expect(formatWhen(new Date(2026, 11, 16, 9, 0).toISOString(), "en-US", now)).toBe("3 h ago");
    expect(formatWhen(new Date(2026, 11, 15, 9, 0).toISOString(), "en-US", now)).toBe("yesterday");
    expect(formatWhen(new Date(2026, 10, 2, 9, 0).toISOString(), "en-US", now)).toBe("Nov 2");
    expect(formatWhen("nope", "en-US", now)).toBe("nope");
  });

  it("says when something happened the same way in every module", () => {
    const now = new Date(2026, 11, 16, 12, 0, 0);
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    expect(formatAgo(ago(30_000), "en-US", now)).toBe("just now");
    expect(formatAgo(ago(5 * 60_000), "en-US", now)).toBe("5 min ago");
    expect(formatAgo(ago(3 * 3_600_000), "en-US", now)).toBe("3 h ago");
    expect(formatAgo(new Date(2026, 11, 15, 9, 0).toISOString(), "en-US", now)).toBe("yesterday");
    expect(formatAgo(new Date(2026, 11, 13, 12, 0).toISOString(), "en-US", now)).toBe("Dec 13");
    expect(formatAgo(new Date(2026, 10, 6, 12, 0).toISOString(), "en-US", now)).toBe("Nov 6");
    expect(formatAgo(new Date(2025, 11, 1, 12, 0).toISOString(), "en-US", now)).toBe("Dec 1, 2025");
    expect(formatAgo("nope", "en-US", now)).toBe("nope");
    expect(formatAgo(null, "en-US", now)).toBe("");
  });
});
