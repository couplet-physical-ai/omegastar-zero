import { describe, expect, test } from "bun:test";

import { formatF64, jsonText, parseJson } from "./json.ts";
import { serdeF64 } from "./json-float.ts";

/// serde_json's f64 reading written plainly: the u64 significand as a `bigint`, Rust's `as f64` as `Number`.
function reference(token: string): number {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?)(\d+))?$/.exec(token);
  if (m === null) throw new Error(token);
  const [, sign = "", int = "", frac = "", expSign = "", expDigits] = m;
  const max = 18_446_744_073_709_551_615n;
  let sig = 0n;
  let exponent = 0;
  let full = false;
  for (const ch of int) {
    if (!full && sig * 10n + BigInt(ch) <= max) sig = sig * 10n + BigInt(ch);
    else {
      full = true;
      exponent += 1;
    }
  }
  for (const ch of frac) {
    if (sig * 10n + BigInt(ch) > max) break;
    sig = sig * 10n + BigInt(ch);
    exponent -= 1;
  }
  if (expDigits !== undefined) {
    const exp = BigInt(expDigits);
    if (exp > 2_147_483_647n) return sig !== 0n && expSign !== "-" ? (sign === "" ? Infinity : -Infinity) : sign === "" ? 0 : -0;
    exponent = Math.max(-2_147_483_648, Math.min(2_147_483_647, expSign === "-" ? exponent - Number(exp) : exponent + Number(exp)));
  }
  let f = Number(sig);
  for (;;) {
    if (Math.abs(exponent) <= 308) {
      const pow = Number(`1e${Math.abs(exponent)}`);
      f = exponent >= 0 ? f * pow : f / pow;
      break;
    }
    if (f === 0) break;
    if (exponent >= 0) return sign === "" ? Infinity : -Infinity;
    f /= 1e308;
    exponent += 308;
  }
  return sign === "" ? f : -f;
}

let seed = 12_345;
function random(n: number): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * n);
}

function digits(n: number): string {
  let out = "";
  for (let i = 0; i < n; i++) out += String(random(10));
  return out;
}

function randomToken(): string {
  const sign = random(2) === 0 ? "" : "-";
  const intLen = random(4) === 0 ? 1 + random(30) : 1 + random(4);
  const intPart = random(5) === 0 ? "0" : String(1 + random(9)) + digits(intLen - 1);
  const frac = random(3) === 0 ? "" : `.${random(4) === 0 ? "0".repeat(random(20)) : ""}${digits(1 + random(25))}`;
  const exp = random(2) === 0 ? "" : `e${["", "+", "-"][random(3)]}${random(340)}`;
  return `${sign}${intPart}${frac}${exp}`;
}

describe("serdeF64", () => {
  test("serde_json 1.0.157's values (v0.2.5)", () => {
    expect(formatF64(serdeF64("123456789012345678901234"))).toBe("1.2345678901234567e+23");
    expect(formatF64(serdeF64("100000000000000000000000.5"))).toBe("1e+23");
    expect(formatF64(serdeF64("2.2250738585072011e-308"))).toBe("2.2250738585072014e-308");
    expect(formatF64(serdeF64("594896636437624700000"))).toBe("5.948966364376248e+20");
    expect(serdeF64("1e99999999999")).toBe(Infinity);
    expect(Object.is(serdeF64("-0e99999999999"), -0)).toBe(true);
    expect(serdeF64("1e-400")).toBe(0);
  });

  test("matches the plain reference on random tokens", () => {
    const wrong: string[] = [];
    for (let k = 0; k < 200_000; k++) {
      const token = randomToken();
      const got = serdeF64(token);
      if (!Object.is(got, reference(token))) wrong.push(`${token}: ${got} vs ${reference(token)}`);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  test("up to 15 digits and no exponent, JSON.parse already gives serde's value", () => {
    for (let k = 0; k < 200_000; k++) {
      const intPart = String(random(1_000_000));
      const token = `${intPart}.${digits(1 + random(15 - intPart.length))}`;
      expect(serdeF64(token)).toBe(Number(token));
    }
  });

  test("parseJson gives serde's values", () => {
    expect(jsonText(parseJson('{"v":123456789012345678901234}'))).toBe('{"v":1.2345678901234567e+23}');
    expect(jsonText(parseJson("[100000000000000000000000.5,0.1]"))).toBe("[1e+23,0.1]");
    expect(jsonText(parseJson("2.2250738585072011e-308"))).toBe("2.2250738585072014e-308");
  });
});
