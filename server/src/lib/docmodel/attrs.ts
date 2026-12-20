// Attribute values checked exactly like the editor's `attrError` (the editor's app/src/modules/docs/schema/pm.ts):
// a value the client would refuse makes y-prosemirror delete the element, so the server never writes one.
import * as json from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { schema } from "./schema.ts";
import type { AttrSpec } from "./schema.ts";
import { parseU32, toAsciiLowercase } from "./rs.ts";
import * as urls from "./urls.ts";

/** The outcome of checking one attribute value. */
export type Check =
  | { kind: "Ok"; value: Json }
  /** The value was refused and dropped to null (a URL the editor would not keep; never trimmed or repaired). */
  | { kind: "Sanitized"; value: Json }
  | { kind: "Bad"; why: string };

export const Check = {
  Ok(value: Json): Check {
    return { kind: "Ok", value };
  },
  Sanitized(value: Json): Check {
    return { kind: "Sanitized", value };
  },
  Bad(why: string): Check {
    return { kind: "Bad", why };
  },
  /** `Check == Check`. */
  eq(a: Check, b: Check): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === "Bad") return a.why === (b as { why: string }).why;
    return json.eq(a.value, (b as { value: Json }).value);
  },
} as const;

/**
 * The stored form of a value from outside, before `check`: a `lowercase` attr's value that passes its pattern only
 * once lowercased is lowercased (a person id of any case). Stored values are canonical, so `check` stays strict.
 */
export function canonical(spec: AttrSpec, value: Json): [Json, boolean] {
  if (
    typeof value === "string" &&
    spec.lowercase &&
    !stringOk(spec, value) &&
    stringOk(spec, toAsciiLowercase(value))
  ) {
    return [toAsciiLowercase(value), true];
  }
  return [value, false];
}

/** `check` of a value a write gives (JSON, an op, a resolution): put in its stored form first. */
export function checkGiven(spec: AttrSpec, value: Json): Check {
  return check(spec, canonical(spec, value)[0]);
}

/** Checks `value` against `spec`; a URL is kept exactly as given or, when refused and nullable, dropped to null. */
export function check(spec: AttrSpec, value: Json): Check {
  if (value === null) {
    return spec.nullable ? Check.Ok(value) : Check.Bad(`\`${spec.name}\` cannot be null`);
  }
  if (spec.kind === "url") return checkUrl(spec, value);
  return passes(spec, value) ? Check.Ok(value) : Check.Bad(describe(spec));
}

function checkUrl(spec: AttrSpec, value: Json): Check {
  if (typeof value !== "string") return Check.Bad(describe(spec));
  if (urlOk(spec, value)) return Check.Ok(value);
  return spec.nullable ? Check.Sanitized(null) : Check.Bad(describe(spec));
}

/** The whole rule for a `url` attr: `urlAllowed` with its schemes and `relative`, and `maxLength`. */
export function urlOk(spec: AttrSpec, s: string): boolean {
  return stringOk(spec, s) && urlAllowed(s, spec.schemes, Relative.from(spec.relative));
}

/** `urlOk` for attr `attr` of node or mark `owner` (false when there is no such attr). */
export function urlOkFor(owner: string, attr: string, value: string): boolean {
  const a = specOf(owner, attr);
  return a !== undefined && urlOk(a, value);
}

/** True when `value` passes the rule of attr `attr` of node or mark `owner` as given (writers re-check with it). */
export function attrOk(owner: string, attr: string, value: Json): boolean {
  const a = specOf(owner, attr);
  if (a === undefined) return false;
  const c = check(a, json.clone(value));
  return c.kind === "Ok" && json.eq(c.value, value);
}

function specOf(owner: string, attr: string): AttrSpec | undefined {
  const s = schema();
  return s.node(owner)?.[1].attr(attr) ?? s.mark(owner)?.[1].attr(attr);
}

/**
 * Attribute associated with a refused URL: links use `href`, images use `src`, and cards use `url`.
 * Embeds outside the provider list fall back to link cards, so the card URL rule applies.
 */
function ownerOf(what: string): [string, string] {
  switch (what) {
    case "link":
      return ["link", "href"];
    case "image":
      return ["image", "src"];
    default:
      return ["linkCard", "url"];
  }
}

/**
 * One `ReadNotes` entry gives the URL purpose, its `scheme://host`, and the refusal reason.
 * It omits paths, queries, userinfo, and payloads, and is capped at 200 characters.
 */
export function refusal(what: string, url: string): string {
  const [owner, attr] = ownerOf(what);
  const a = specOf(owner, attr);
  const why = a === undefined ? "not a URL attr" : reason(a, url);
  return urls.cap(`${what} ${urls.target(url)}: ${why}`);
}

/** Why `urlOk` refuses `s` for `spec`. */
function reason(spec: AttrSpec, s: string): string {
  if (hasForbidden(s)) return "a space, control character or backslash";
  if (!stringOk(spec, s)) return "longer than allowed";
  if (s.startsWith("/") || s.startsWith("#")) {
    return spec.relative ? "a path that leaves this site" : "not an absolute URL";
  }
  if (hasUserinfo(s)) return "a user name or password in the URL";
  return urls.scheme(s) !== undefined ? "a scheme that is not allowed" : "no scheme";
}

/**
 * URL-forbidden characters include C0 controls and spaces, DEL, C1 controls, and no-break space.
 * The rule also rejects Unicode space separators, line and paragraph separators, BOM, and backslash.
 */
const FORBIDDEN: readonly [number, number][] = [
  [0x0000, 0x0020],
  [0x007f, 0x00a0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
  [0x5c, 0x5c],
];

function forbidden(c: number): boolean {
  return FORBIDDEN.some(([lo, hi]) => c >= lo && c <= hi);
}

/** `s.chars().any(forbidden)`: every forbidden char is in the BMP and no surrogate, so UTF-16 units suffice. */
function hasForbidden(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (forbidden(s.charCodeAt(i))) return true;
  }
  return false;
}

/** Whether a URL may use a relative form (`#…`, `/…`) rather than a listed scheme. */
export type Relative = "Allowed" | "Refused";
export const Relative = {
  Allowed: "Allowed",
  Refused: "Refused",
  /** `From<bool>`: `true` is `Allowed`. */
  from(b: boolean): Relative {
    return b ? "Allowed" : "Refused";
  },
} as const;

/**
 * The one URL rule (editor `urlAllowed`, cases `schema/url-cases.json`), nothing trimmed: no `FORBIDDEN` char;
 * `relative` allows `#…` and `/…` (not `//`, `/\`); else a listed `scheme:`. `maxLength` is the caller's.
 */
export function urlAllowed(value: string, schemes: readonly string[], relative: Relative): boolean {
  if (hasForbidden(value)) return false;
  if (relative === Relative.Allowed && sameOrigin(value)) return true;
  const sc = urls.scheme(value);
  return sc !== undefined && schemes.includes(sc) && !hasUserinfo(value);
}

/** Schemes whose authority WHATWG finds after any number of slashes (`https:host`, `https:///host`). */
const SPECIAL: readonly string[] = ["http", "https", "ws", "wss", "ftp", "file"];

/**
 * The authority as the WHATWG URL parser finds it: after `scheme:` and the slashes (`//` for other schemes), up
 * to the first `/`, `?` or `#`. Never the path, query or fragment: `https://host/@user` has no userinfo.
 */
function authority(value: string): string | undefined {
  const sc = urls.scheme(value);
  if (sc === undefined) return undefined;
  // The scheme is ASCII, so its byte length is its UTF-16 length.
  let rest = value.slice(sc.length + 1);
  if (SPECIAL.includes(sc)) {
    let i = 0;
    while (i < rest.length && rest.charCodeAt(i) === 0x2f) i++;
    rest = rest.slice(i);
  } else {
    if (!rest.startsWith("//")) return undefined;
    rest = rest.slice(2);
  }
  const m = /[/?#]/.exec(rest);
  return m === null ? rest : rest.slice(0, m.index);
}

/** A user name or password in the authority (anything before its last `@`): refused for every url attr. */
export function hasUserinfo(value: string): boolean {
  return authority(value)?.includes("@") === true;
}

/** A fragment, or a path on this origin (`/x`; `//host` and `/\host` would leave it). */
function sameOrigin(value: string): boolean {
  const c0 = value[0];
  if (c0 === "#") return true;
  if (c0 === "/") {
    const c1 = value[1];
    return c1 !== "/" && c1 !== "\\";
  }
  return false;
}

/** The value rule of every non-URL kind (`check` without the null rule). */
export function passes(spec: AttrSpec, v: Json): boolean {
  switch (spec.kind) {
    case "integer":
      return isInteger(v) && inRange(spec, json.asF64(v) as number);
    case "number": {
      const n = json.asF64(v);
      return n !== undefined && Number.isFinite(n) && inRange(spec, n);
    }
    case "integerArray":
      return (
        Array.isArray(v) && itemsFit(spec, v) && v.every((x) => isInteger(x) && inRange(spec, json.asF64(x) as number))
      );
    case "string":
    case "boolean":
    case "enum":
    case "uuid":
    case "url":
    case "date":
      return passesText(spec, v);
  }
}

/** At most `maxItems` items (the editor's `integerArray` check). */
function itemsFit(spec: AttrSpec, a: readonly Json[]): boolean {
  return spec.maxItems === undefined || a.length <= spec.maxItems;
}

/**
 * True when the array in `attrs[spec.name]` does not match the checked `lengthEquals` value.
 * Missing or null arrays are not considered mismatches.
 */
export function wrongLength(spec: AttrSpec, attrs: JsonObject): boolean {
  const other = spec.lengthEquals;
  if (other === undefined) return false;
  const items = json.get(attrs, spec.name);
  if (!Array.isArray(items)) return false;
  const n = json.asF64(json.get(attrs, other));
  return n !== Math.min(items.length, 0xffffffff);
}

/**
 * Returns the first spec whose array length mismatches its checked `lengthEquals` value.
 * Validation refuses it; repair restores its default.
 */
export function lengthOff(specs: readonly AttrSpec[], attrs: JsonObject): AttrSpec | undefined {
  return specs.find((s) => wrongLength(s, attrs));
}

/** Why `lengthOff` refused `spec`. */
export function lengthReason(owner: string, spec: AttrSpec): string {
  const other = spec.lengthEquals ?? "";
  return `\`${owner}\`: \`${spec.name}\` must hold as many items as \`${other}\` (one per spanned column) or be null`;
}

function passesText(spec: AttrSpec, v: Json): boolean {
  switch (spec.kind) {
    case "string":
      return typeof v === "string" && stringOk(spec, v);
    case "boolean":
      return typeof v === "boolean";
    case "enum":
      return typeof v === "string" && spec.values.includes(v);
    case "uuid":
      return typeof v === "string" && isUuid(v);
    case "date":
      return typeof v === "string" && isDate(v);
    case "integer":
    case "number":
    case "url":
    case "integerArray":
      return false;
  }
}

/** Largest integer JS represents exactly (`Number.MAX_SAFE_INTEGER`); yrs writes anything larger as a `BigInt`. */
export const MAX_SAFE_INTEGER: number = Number.MAX_SAFE_INTEGER;

/** `MAX_SAFE_INTEGER` as a float, exact below 2^53. */
export const MAX_SAFE_F64: number = 9_007_199_254_740_991.0;

const TWO_64 = 18446744073709551616;
const TWO_63 = 9223372036854775808;

/**
 * The integer part of `f`: NaN and negatives give 0, anything past `u64::MAX` gives `u64::MAX` (as a number, so
 * 2^64).
 */
export function floatToU64(f: number): number {
  if (Number.isNaN(f) || f <= 0) return 0;
  if (f >= TWO_64) return TWO_64;
  return Math.trunc(f);
}

/** The integer part of `f`, saturating at the `i64` range; NaN gives 0. */
export function floatToI64(f: number): number {
  if (Number.isNaN(f)) return 0;
  if (f >= TWO_63) return TWO_63;
  if (f <= -TWO_63) return -TWO_63;
  return Math.trunc(f) + 0;
}

/**
 * JS `Number.isSafeInteger`: integral, finite and |n| ≤ 2^53 − 1 (`2.0` counts). A serde integer past the i64 range
 * (`is_u64`) and any float past 2^53 − 1 fail the same bound.
 */
function isInteger(v: Json): boolean {
  const n = json.asF64(v);
  return n !== undefined && Number.isSafeInteger(n);
}

function inRange(spec: AttrSpec, n: number): boolean {
  return (spec.min === undefined || n >= spec.min) && (spec.max === undefined || n <= spec.max);
}

/** `maxLength` counts UTF-16 code units, like JS `string.length`. U+0000 is refused (PostgreSQL cannot store it). */
function stringOk(spec: AttrSpec, s: string): boolean {
  const lenOk = spec.maxLength === undefined || s.length <= spec.maxLength;
  return lenOk && !s.includes("\0") && (spec.regex === undefined || spec.regex.test(s));
}

function describe(spec: AttrSpec): string {
  let what: string;
  switch (spec.kind) {
    case "string":
      what = "a string matching its pattern and length, without U+0000";
      break;
    case "integer":
      what = "an integer in range";
      break;
    case "number":
      what = "a finite number in range";
      break;
    case "boolean":
      what = "true or false";
      break;
    case "enum":
      what = "one of its listed values";
      break;
    case "uuid":
      what = "a UUID";
      break;
    case "url":
      what = urlWhat(spec);
      break;
    case "date":
      what = "a date like 2026-11-13";
      break;
    case "integerArray":
      what = "an array of integers in range";
      break;
  }
  const values = spec.values.length === 0 ? "" : ` (${spec.values.join("|")})`;
  const items = spec.maxItems === undefined ? "" : `, at most ${spec.maxItems} items`;
  return `\`${spec.name}\` must be ${what}${values}${items}`;
}

function urlWhat(spec: AttrSpec): string {
  return spec.relative
    ? "a URL with an allowed scheme, a path starting with one `/` or a `#` fragment, without spaces or a user name"
    : "an absolute URL with an allowed scheme, without spaces or a user name";
}

function isHex(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** 8-4-4-4-12 hex, either case (36 bytes; any non-ASCII char makes it fail). */
export function isUuid(s: string): boolean {
  if (s.length !== 36) return false;
  for (let i = 0; i < 36; i++) {
    const c = s.charCodeAt(i);
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (c !== 0x2d) return false;
    } else if (!isHex(c)) {
      return false;
    }
  }
  return true;
}

/** `YYYY-MM-DD` with month 01-12 and day 01-31. */
export function isDate(s: string): boolean {
  // Ten bytes, all checked ASCII below: a non-ASCII char fails the digit or dash test.
  if (s.length !== 10 || s.charCodeAt(4) !== 0x2d || s.charCodeAt(7) !== 0x2d) return false;
  for (const i of [0, 1, 2, 3, 5, 6, 8, 9]) if (!isDigit(s.charCodeAt(i))) return false;
  const month = parseU32(s.slice(5, 7)) ?? 0;
  const day = parseU32(s.slice(8, 10)) ?? 0;
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}
