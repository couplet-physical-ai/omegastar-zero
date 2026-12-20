// chrono's text forms on Temporal, checked against Rust ground truth (chrono 0.4.45, uuid 1.29.3, axum 0.8.9):
// accepted or refused, and the value. Error texts are the libraries' and are not compared.

import { describe, expect, test } from "bun:test";

import { F64, parseJson } from "../json.ts";
import { digest, SETS } from "../testdata/time-fuzz.ts";
import golden from "../testdata/time-fuzz.json" with { type: "json" };
import { chronoNaive, chronoTimestamp, timestampMicros, toDbPrecision } from "../time.ts";
import { parseUuid } from "../uuid.ts";
import {
  ChronoError,
  formatUtc,
  parseDateTime,
  parseDateTimeDb,
  parseInstant,
  parseNaiveDate,
  parseRfc3339Strict,
  parseYmd,
} from "./chrono.ts";
import { deserializeForm, deserializeJson, deserializeQuery, deserializeValue, REJECTION, SerdeError } from "./index.ts";
import { stringParsers } from "./schema.ts";
import first from "./testdata/oracle.json" with { type: "json" };
import second from "./testdata/oracle-2.json" with { type: "json" };
import { schemas } from "./testdata/schemas.ts";

const attempt = (f: () => string) => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

describe("DateTime<Utc> FromStr (job.json cases)", () => {
  test("accepted texts, written back in UTC with nanoseconds and leap seconds", () => {
    const cases: [string, string][] = [
      ["2026-12-19t10:00:00z", "2026-12-19T10:00:00Z"],
      ["2026-12-19 10:00:00+01:00", "2026-12-19T09:00:00Z"],
      ["2026-12-19T10:00:00.5-05:30", "2026-12-19T15:30:00.500Z"],
      ["2026-12-19T10:00:00.123+0100", "2026-12-19T09:00:00.123Z"],
      ["2026-12-19T10:00:00 UTC", "2026-12-19T10:00:00Z"],
      ["2016-12-31T23:59:60Z", "2016-12-31T23:59:60Z"],
      ["2016-12-31T23:59:60.5+01:00", "2016-12-31T22:59:60.500Z"],
      ["2016-12-31T23:59:60.999999999Z", "2016-12-31T23:59:60.999999999Z"],
      ["2026-12-19T10:00:00.123456789Z", "2026-12-19T10:00:00.123456789Z"],
      ["2026-12-19T10:00:00.000000001Z", "2026-12-19T10:00:00.000000001Z"],
      ["2026-12-19T10:00:00.1234567891234Z", "2026-12-19T10:00:00.123456789Z"],
      ["1960-01-01T00:00:00.0000001Z", "1960-01-01T00:00:00.000000100Z"],
      ["-0001-12-19T10:00:00Z", "-0001-12-19T10:00:00Z"],
      ["+10000-01-01T00:00:00Z", "+10000-01-01T00:00:00Z"],
      ["2026-12-19T10:00:00\u221205:00", "2026-12-19T15:00:00Z"],
      ["2026-12-19T10:00:00+05 : 30", "2026-12-19T04:30:00Z"],
      ["2026-12-19T10:00:00\u00a0Z", "2026-12-19T10:00:00Z"],
    ];
    for (const [text, utc] of cases) expect([text, parseDateTime(text)]).toEqual([text, utc]);
  });

  test("refused texts", () => {
    for (const text of [
      "2026-12-19T10:00",
      "2026-12-19T10:00:00Zx",
      "2026-12-19T10:00:00+05:60",
      "2026-12-19T10:00:00+24:00",
      "+262142-12-31T23:59:59-01:00",
      "2026-12-19T10:00:00+05",
      "yesterday",
    ]) {
      expect(() => parseDateTime(text)).toThrow(ChronoError);
    }
  });

  test("a leap second folds into the next second for arithmetic and for the database", () => {
    expect(parseInstant("2016-12-31T23:59:60.5Z")).toEqual({ ns: 1_483_228_800_500_000_000n, leap: true });
    expect(parseDateTimeDb("2016-12-31T23:59:60.5Z")).toBe("2017-01-01T00:00:00.500Z");
    expect(formatUtc(1_483_228_800_500_000_000n, true)).toBe("2016-12-31T23:59:60.500Z");
  });

  test("NaiveDate FromStr", () => {
    expect(parseNaiveDate(" 2026-1-2 ")).toBe("2026-01-02");
    expect(parseNaiveDate("+10000-01-01")).toBe("+10000-01-01");
    expect(parseNaiveDate("-0001-12-31")).toBe("-0001-12-31");
    for (const bad of ["20261-01-01", "2025-02-29", "2026-13-01", "+262143-01-01", "\ufeff2026-01-02"]) {
      expect(() => parseNaiveDate(bad)).toThrow(ChronoError);
    }
  });
});

describe("strict siblings (platform values.ts parity literals)", () => {
  test("parseYmd is `NaiveDate::parse_from_str(text, \"%Y-%m-%d\")`", () => {
    const ok: [string, string][] = [
      ["2026-01-02", "2026-01-02"],
      ["2026-1-2", "2026-01-02"],
      [" 2026- 1- 2", "2026-01-02"],
      ["+12026-01-02", "+12026-01-02"],
      ["-0001-01-01", "-0001-01-01"],
      ["0-01-01", "0000-01-01"],
      ["2024-02-29", "2024-02-29"],
      ["2026-02-28", "2026-02-28"],
    ];
    for (const [text, date] of ok) expect([text, parseYmd(text)]).toEqual([text, date]);
    for (const bad of ["2026-01-02 ", "20261-01-01", "2025-02-29", "2026-13-01", "2026-01-00", "2026/01/02", "", "+262143-01-01", "2026-02-30"]) {
      expect([bad, parseYmd(bad)]).toEqual([bad, undefined]);
    }
  });

  test("parseRfc3339Strict is `DateTime::parse_from_rfc3339(text)` in UTC", () => {
    const ok: [string, string][] = [
      ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
      ["2026-01-01t00:00:00.123456z", "2026-01-01T00:00:00.123456Z"],
      ["2026-01-01 00:00:00.1234567891-00:30", "2026-01-01T00:30:00.123456789Z"],
      ["2026-01-01T00:00:00.000001\u221201:00", "2026-01-01T01:00:00.000001Z"],
      ["2016-12-31T23:59:60+01:00", "2016-12-31T22:59:60Z"],
      ["0000-01-01T00:00:00+01:00", "-0001-12-31T23:00:00Z"],
      ["9999-12-31T23:00:00-05:00", "+10000-01-01T04:00:00Z"],
      ["2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00Z"],
      ["2026-01-01T00:00:00.5+01:00", "2025-12-31T23:00:00.500Z"],
      ["2026-12-19T19:55:52.430795751Z", "2026-12-19T19:55:52.430795751Z"],
    ];
    for (const [text, utc] of ok) expect([text, parseRfc3339Strict(text)]).toEqual([text, utc]);
    for (const bad of [
      "2026-01-01T00:00:00",
      "2026-01-01T00:00:00+0100",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00.Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00Zx",
      "2026-02-30T00:00:00Z",
      "2026-01-01 00:00:00 UTC",
      "2026-1-01T00:00:00Z",
    ]) {
      expect([bad, parseRfc3339Strict(bad)]).toEqual([bad, undefined]);
    }
  });

  test("UUID forms", () => {
    const id = "936da01f-9abd-4d9d-80c7-02af85c822a8";
    for (const form of [id, id.toUpperCase(), id.replaceAll("-", ""), `{${id}}`, `URN:uuid:${id}`]) expect(parseUuid(form)).toBe(id);
    for (const bad of [`{${id}`, `${id} `, id.slice(1), "x", `{${id.replaceAll("-", "")}}`, "nope"]) {
      expect(typeof parseUuid(bad)).toBe("object");
    }
  });
});

interface Row {
  ex: string;
  ty: string;
  in?: string;
  b64?: string;
  status: number;
  value?: unknown;
}

function normal(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof F64) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "object" && JSON.isRawJSON(value)) return Number((value as { rawJSON: string }).rawJSON);
  if (Array.isArray(value)) return value.map((v) => normal(v) ?? null);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const n = normal(v);
      if (n !== undefined) out[k] = n;
    }
    return out;
  }
  return value;
}

describe("axum extractor cases that reach a uuid, DateTime or NaiveDate parser", () => {
  test("accept or refuse as axum did, with the same value", () => {
    const kinds = ["uuid", "datetime", "datetimeDb", "date"] as const;
    const saved = kinds.map((k) => stringParsers[k].parse);
    let reached = false;
    kinds.forEach((k, i) => {
      stringParsers[k].parse = (s) => {
        reached = true;
        return (saved[i] as (s: string) => unknown)(s);
      };
    });
    const mismatches: string[] = [];
    let count = 0;
    try {
      for (const row of [...(first as Row[]), ...(second as Row[])]) {
        const schema = schemas[row.ty];
        if (row.ex === "valuetext" || schema === undefined) continue;
        reached = false;
        const bytes = row.b64 === undefined ? new TextEncoder().encode(row.in ?? "") : Buffer.from(row.b64, "base64");
        let status = 200;
        let value: unknown;
        try {
          if (row.ex === "value") value = deserializeValue(parseJson(row.in ?? ""), schema);
          else if (row.ex === "json") value = deserializeJson(bytes, schema);
          else if (row.ex === "slice") value = deserializeJson(bytes, schema, { paths: false });
          else if (row.ex === "query") value = deserializeQuery(row.in ?? "", schema);
          else value = deserializeForm(bytes, schema);
        } catch (e) {
          if (!(e instanceof SerdeError)) throw e;
          const r = row.ex === "json" ? (e.kind === "data" ? REJECTION.jsonData : REJECTION.jsonSyntax) : row.ex === "query" ? REJECTION.query : REJECTION.formBody;
          status = row.ex === "slice" || row.ex === "value" ? 400 : r.status;
        }
        if (!reached) continue;
        count += 1;
        const same = status === row.status && (status !== 200 || JSON.stringify(normal(row.value)) === JSON.stringify(normal(value)));
        if (!same) mismatches.push(`${row.ex} ${row.ty} ${row.in ?? row.b64}: rust ${row.status} ${JSON.stringify(row.value)}, here ${status} ${JSON.stringify(value)}`);
      }
    } finally {
      kinds.forEach((k, i) => {
        stringParsers[k].parse = saved[i] as (s: string) => unknown;
      });
    }
    expect(mismatches).toEqual([]);
    // 412 rows reached these parsers when this was written; the serde layer may settle some rows before them.
    expect(count).toBeGreaterThan(300);
  });
});

const dateTime = (s: string) => attempt(() => `${parseDateTime(s)} ${parseDateTimeDb(s)} ${parseInstant(s).ns}`);

describe("seeded differential sets against the chrono and uuid ports", () => {
  const answers: Record<keyof typeof SETS, (input: never) => string | undefined> = {
    datetimeMutated: dateTime,
    datetimeStructured: dateTime,
    naiveDate: (s: string) => attempt(() => parseNaiveDate(s)),
    uuid: (s: string) => {
      const parsed = parseUuid(s);
      return typeof parsed === "string" ? parsed : undefined;
    },
    postgres: (p: { text: string; naive: boolean }) =>
      attempt(() => (p.naive ? chronoNaive(p.text) : `${chronoTimestamp(p.text)} ${timestampMicros(p.text)} ${toDbPrecision(p.text)}`)),
    ymd: (s: string) => parseYmd(s),
    rfc3339: (s: string) => parseRfc3339Strict(s),
  };
  for (const name of Object.keys(SETS) as (keyof typeof SETS)[]) {
    test(name, () => {
      const answer = answers[name] as (input: unknown) => string | undefined;
      const got = digest((SETS[name]() as unknown[]).map((input) => answer(input)));
      expect(got).toEqual((golden as Record<string, { accepted: number; hash: string }[]>)[name] as { accepted: number; hash: string }[]);
    });
  }
});
