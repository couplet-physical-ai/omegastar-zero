// KEEP(H1: serde_json's non-roundtrip f64 parse has no npm equivalent; evidence src/core/json-float.test.ts)
// serde_json 1.0.157 without `float_roundtrip` (de.rs) reads a number token into an `f64` this way.
// The digits go into a u64 significand until the next digit would overflow it.
// Then that `f64` is multiplied or divided by a power of ten from a table, so it is not always correctly rounded.

/// `1e0` to `1e308`, each the correctly rounded double, as Rust's literals are.
const POW10: readonly number[] = Array.from({ length: 309 }, (_, k) => Number(`1e${k}`));

/// `u64::MAX / 10` as its first 15 digits and its last 4.
const MAX_HI = 184_467_440_737_095;
const MAX_LO = 5161;
const I32_MAX = 2_147_483_647;

/// The value serde_json read from a valid JSON number token, or an infinity where it refused the token as out of range.
export function serdeF64(token: string): number {
  const n = token.length;
  const positive = token.charCodeAt(0) !== 0x2d;
  let i = positive ? 0 : 1;
  // The u64 significand is `hi * 10^(count - 15) + lo`: `hi` holds its first 15 digits, `lo` the rest.
  let hi = 0;
  let lo = 0;
  let count = 0;
  let exponent = 0;
  // parse_integer, parse_decimal and their overflow paths in one loop.
  // Past the overflow an integer digit adds one to the exponent and a fraction digit is dropped.
  // The first fraction digit checks the overflow again, as parse_decimal does after parse_long_integer.
  let fraction = false;
  let full = false;
  let c = 0;
  for (; i < n; i++) {
    c = token.charCodeAt(i);
    const d = c - 0x30;
    if (d < 0 || d > 9) {
      if (c !== 0x2e) break;
      fraction = true;
      full = false;
      continue;
    }
    if (full) {
      if (!fraction) exponent += 1;
      continue;
    }
    if (count < 15) {
      if (count !== 0 || d !== 0) {
        hi = hi * 10 + d;
        count += 1;
      }
    } else if (count < 19 || (count === 19 && fits(hi, lo, d))) {
      lo = lo * 10 + d;
      count += 1;
    } else {
      full = true;
      if (!fraction) exponent += 1;
      continue;
    }
    if (fraction) exponent -= 1;
  }
  if (c === 0x65 || c === 0x45) {
    // parse_exponent, then parse_exponent_overflow past i32::MAX.
    c = token.charCodeAt(++i);
    const positiveExp = c !== 0x2d;
    if (c === 0x2b || c === 0x2d) i += 1;
    let exp = 0;
    for (; i < n; i++) {
      const digit = token.charCodeAt(i) - 0x30;
      if (exp > (I32_MAX - digit) / 10) {
        if (count > 0 && positiveExp) return positive ? Infinity : -Infinity;
        return positive ? 0 : -0;
      }
      exp = exp * 10 + digit;
    }
    exponent = Math.max(-I32_MAX - 1, Math.min(I32_MAX, positiveExp ? exponent + exp : exponent - exp));
  }
  // f64_from_parts: `significand as f64`, then one multiply or divide by a power of ten.
  let f = count <= 15 ? hi : u64ToF64(hi, POW10[count - 15] as number, lo);
  for (;;) {
    const pow = POW10[Math.abs(exponent)];
    if (pow !== undefined) {
      if (exponent >= 0) f *= pow;
      else f /= pow;
      break;
    }
    if (f === 0) break;
    if (exponent >= 0) return positive ? Infinity : -Infinity;
    f /= 1e308;
    exponent += 308;
  }
  return positive ? f : -f;
}

/// Whether the 19-digit significand `hi * 10^4 + lo` times 10 plus `digit` still fits a u64.
function fits(hi: number, lo: number, digit: number): boolean {
  return hi < MAX_HI || (hi === MAX_HI && (lo < MAX_LO || (lo === MAX_LO && digit <= 5)));
}

/// `(hi * scale + lo) as f64`, rounded once to the nearest double as Rust's `u64 as f64` is.
/// `hi < 10^15` splits as `hh * 2^26 + hl`, so both products are exact and only the last sum rounds.
function u64ToF64(hi: number, scale: number, lo: number): number {
  const hh = Math.floor(hi / 67_108_864);
  const hl = hi - hh * 67_108_864;
  return hh * scale * 67_108_864 + (hl * scale + lo);
}
