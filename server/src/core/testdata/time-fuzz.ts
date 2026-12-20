//! Seeded inputs for the differential checks of the date, time and UUID parsers (`serde/chrono.test.ts`).
//! `time-fuzz.json` holds what the earlier line-by-line ports of chrono 0.4.45 and uuid 1.29.3 (checked
//! against the Rust oracle) answered for them: per block of 1000 inputs, the number accepted and a hash
//! of the answers.

import { createHash } from "node:crypto";

function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function mutations(seed: number, seeds: readonly string[], alphabet: string, count: number, most: number): string[] {
  const rnd = random(seed);
  const chars = [...alphabet];
  const pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)] as T;
  return Array.from({ length: count }, () => {
    let s = pick(seeds);
    for (let k = rnd(most + 1); k > 0; k--) {
      const i = rnd(s.length + 1);
      const kind = rnd(4);
      if (kind === 0) s = s.slice(0, i) + s.slice(i + 1);
      else if (kind === 1) s = s.slice(0, i) + pick(chars) + s.slice(i);
      else if (kind === 2) s = s.slice(0, i) + pick(chars) + s.slice(i + 1);
      else s = s.slice(0, i);
    }
    return s;
  });
}

const DT_SEEDS = [
  "2026-12-19t10:00:00z", "2026-12-19 10:00:00+01:00", "2026-12-19T10:00:00.5-05:30", "2026-12-19T10:00:00.123+0100",
  "2026-12-19T10:00:00 UTC", "2016-12-31T23:59:60Z", "2016-12-31T23:59:60.5+01:00", "2026-12-19T10:00:00.1234567891234Z",
  "-0001-12-19T10:00:00Z", "+10000-01-01T00:00:00Z", "2026-12-19T10:00:00\u221205:00", "2026-12-19T10:00:00+05 : 30",
  "2026-12-19T10:00:00\u00a0Z", "2026-12-19T10:00:00+05:60", "+262142-12-31T23:59:59-01:00", "2026-01-02T03:04:05Z",
  "2024-02-29T23:59:59.999999999+14:00", "0000-01-01T00:00:00Z", "9999-12-31T23:59:59Z", "2026-1-2T3:4:5Z",
];

/// chrono-shaped texts, mostly valid: odd white space, years, fractions and offsets.
function structured(count: number): string[] {
  const rnd = random(4242);
  const pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)] as T;
  const sp = () => pick(["", "", "", "", " ", "\u00a0", "\u0085", "\ufeff", "\t"]);
  const num = (lo: number, hi: number, w: number) => String(lo + rnd(hi - lo + 1)).padStart(rnd(3) === 0 ? 1 : w, "0");
  const offsets = ["Z", "z", " UTC", "utc", "+00:00", "-05:30", "+0530", "\u221201:00", "+05 : 30", "+24:00", "+05:60", "+05", "+1:00", "-23:59", "UT"];
  return Array.from({ length: count }, () => {
    const year = pick(["", "", "", "+", "-"]) + (rnd(8) === 0 ? String(rnd(300000)) : num(0, 9999, 4));
    const frac = rnd(3) === 0 ? "" : `.${Array.from({ length: 1 + rnd(12) }, () => rnd(10)).join("")}`;
    return `${sp()}${year}${sp()}-${sp()}${num(0, 13, 2)}${sp()}-${sp()}${num(0, 32, 2)}${pick(["T", "t", " ", "_"])}${sp()}${num(0, 24, 2)}${sp()}:${sp()}${num(0, 60, 2)}${sp()}:${sp()}${num(0, 61, 2)}${frac}${sp()}${pick(offsets)}${sp()}`;
  });
}

const p = (n: number, w: number) => String(n).padStart(w, "0");

/// PostgreSQL `timestamptz` and `timestamp` texts (ISO `DateStyle`), `naive` marking the second kind.
function postgres(count: number): { text: string; naive: boolean }[] {
  const rnd = random(7);
  return Array.from({ length: count }, () => {
    const y = 1 + rnd(rnd(10) === 0 ? 262_000 : 9999);
    const frac = rnd(2) ? "" : `.${String(rnd(1_000_000)).padStart(6, "0").replace(/0+$/, "").padEnd(1, "0")}`;
    const off = ["+00", "-03", "+05:30", "+0530", "-09:30", "+14", "-12", "+05:45", "-04:56:02"][rnd(9)];
    const naive = rnd(2) === 0;
    const bc = rnd(20) === 0 ? " BC" : "";
    const text = `${p(y, 4)}-${p(1 + rnd(12), 2)}-${p(1 + rnd(28), 2)} ${p(rnd(24), 2)}:${p(rnd(60), 2)}:${p(rnd(60), 2)}${frac}${naive ? "" : off}${bc}`;
    return { text, naive };
  });
}

const W = " \t\u00a0\u0085\ufeff";
const UUID = "936da01f-9abd-4d9d-80c7-02af85c822a8";

/// The input sets, by name.
export const SETS = {
  datetimeMutated: () => mutations(12345, DT_SEEDS, "0123456789-:.TZtz +\u2212UTCx\u0085\ufeff\u3000\u00a0", 20_000, 3),
  datetimeStructured: () => structured(30_000),
  naiveDate: () =>
    mutations(99, ["2026-01-02", "+10000-01-01", "-0001-12-31", "2024-02-29", "2026-1-2", " 2026-01-02 ", "2026-01-02\u0085", "\ufeff2026-01-02"], "0123456789-:.TZtz +\u2212x\u0085\ufeff\u3000\u00a0", 10_000, 2),
  uuid: () =>
    mutations(
      2024,
      ["0190c0de-0000-7000-8000-000000000001", "{0190c0de-0000-7000-8000-000000000001}", "urn:uuid:0190C0DE-0000-7000-8000-000000000001", "0190c0de00007000800000000000000a", "00000000-0000-0000-0000-000000000000", "0190c0de-0000-0000-0000-000000000001", `URN:uuid:${UUID}`],
      "0123456789abcdefABCDEF-{}:urnidxé ",
      20_000,
      2,
    ),
  postgres: () => postgres(30_000),
  ymd: () => mutations(31, ["2026-01-02", "2026-1-2", " 2026- 1- 2", "+12026-01-02", "-0001-01-01", "0-01-01", "2024-02-29", "2025-02-29", "+262142-12-31"], `0123456789-+ ${W}`, 30_000, 2),
  rfc3339: () =>
    mutations(
      41,
      ["2026-01-01T00:00:00Z", "2026-01-01t00:00:00.123456z", "2026-01-01 00:00:00.1234567891-00:30", "2026-01-01T00:00:00.000001\u221201:00", "2016-12-31T23:59:60+01:00", "0000-01-01T00:00:00+01:00", "9999-12-31T23:00:00-05:00", "2026-01-01T00:00:00+0100", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00.123456789+23:59", "2026-01-01 00:00:00 UTC", "2026-02-30T00:00:00Z"],
      "0123456789-+:.TtZz \u2212",
      40_000,
      2,
    ),
};

/// Per block of 1000 answers (`undefined` = refused): how many were accepted and a hash of them all.
export function digest(answers: (string | undefined)[]): { accepted: number; hash: string }[] {
  const blocks: { accepted: number; hash: string }[] = [];
  for (let i = 0; i < answers.length; i += 1000) {
    const block = answers.slice(i, i + 1000);
    const hash = createHash("sha256").update(JSON.stringify(block.map((a) => a ?? null))).digest("hex").slice(0, 16);
    blocks.push({ accepted: block.filter((a) => a !== undefined).length, hash });
  }
  return blocks;
}
