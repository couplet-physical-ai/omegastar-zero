//! TOML through smol-toml. Reading adds the checks toml 1.2.3 makes beyond the grammar (integer range, nesting
//! depth 80, an overflowing float, an offset without minutes); writing orders keys as a `BTreeMap` does. Typed
//! files decode with zod and the serde-style helpers `struct`, `unitEnum`, `u16` and `fromString`.

import { parse, stringify, TomlError } from "smol-toml";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";

export { TomlError };

/// A parsed table: integers are `bigint`, floats `number`, datetimes Temporal values, tables plain objects.
export type Table = Record<string, unknown>;

export const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

const I64: readonly [bigint, bigint] = [-(2n ** 63n), 2n ** 63n - 1n];
const I128: readonly [bigint, bigint] = [-(2n ** 127n), 2n ** 128n - 1n];

function read(text: string, [min, max]: readonly [bigint, bigint]): Table {
  const doc = parse(text, { integersAsBigInt: true, useLegacyDate: false });
  let infs = 0;
  let zoned = false;
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === "bigint" && (value < min || value > max)) throw new Error("integer number overflowed");
    if (value === Infinity || value === -Infinity) infs += 1;
    else if (value instanceof Temporal.ZonedDateTime) zoned = true;
    else if (Array.isArray(value) || isTable(value)) {
      if (depth > 80) throw new Error("recursion limit exceeded");
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(doc, 0);
  // smol-toml reads `1e400` as inf and accepts an offset without minutes (`+05`); the crate refuses both.
  if (infs > (text.match(/(?<=[=[,{]\s*)[+-]?inf\b/g) ?? []).length) throw new Error("floating-point number overflowed");
  if (zoned && /\d\d:\d\d(:\d\d(\.\d+)?)?[+-]\d\d(?!:)/.test(text)) throw new Error("invalid time offset");
  return doc;
}

/// `toml::from_str::<toml::Table>`: integers must fit an i64.
export const parseToml = (text: string): Table => read(text, I64);

/// `toml::from_str::<T>`: reads `text` (integers up to u128) and decodes the table with `schema`.
export function decodeToml<T extends z.ZodType>(text: string, schema: T): z.output<T> {
  const table = read(text, I128);
  try {
    const result = schema.safeParse(table);
    if (result.success) return result.data;
    throw result.error;
  } catch (error) {
    throw error instanceof z.ZodError ? new TomlDataError(error) : error;
  }
}

/// A table that does not fit the decoded type. The message is zod's readable form of its issues
/// (`z.prettifyError`), such as `✖ invalid socket address syntax` then `→ at listen`, not the raw issue array.
/// A ZodError thrown by a nested parse inside the schema becomes one too.
export class TomlDataError extends Error {
  readonly issues: z.core.$ZodIssue[];

  constructor(error: z.ZodError) {
    // No `cause`: the CLI prints a cause chain, and `issues` already keeps the data.
    super(z.prettifyError(error));
    this.name = "TomlDataError";
    this.issues = error.issues;
  }
}

/// A serde struct: a table, or an array filled field by field. Fields are required unless the shape makes them
/// optional (`#[serde(default)]`); `denyUnknown` refuses other keys, else they are dropped.
export const struct = <T extends z.ZodRawShape>(shape: T, denyUnknown = false) =>
  z.preprocess(
    (v) =>
      Array.isArray(v)
        ? Object.fromEntries(Object.keys(shape).slice(0, v.length).map((k, i) => [k, v[i]]))
        : // serde sees a datetime as a table with one private key, which a struct without `denyUnknown` ignores.
          !denyUnknown && typeof v === "object" && v !== null && !isTable(v)
          ? {}
          : v,
    z.custom<Table>(isTable).pipe(denyUnknown ? z.strictObject(shape) : z.object(shape)),
  );

/// A serde unit enum: the variant's name, or a table holding only it with an empty table or array (`{ a = {} }`).
export const unitEnum = <const T extends readonly [string, ...string[]]>(names: T) =>
  z.preprocess((v) => {
    const [name, inner] = isTable(v) && Object.keys(v).length === 1 ? Object.entries(v)[0]! : [];
    return (Array.isArray(inner) || isTable(inner)) && Object.keys(inner).length === 0 ? name : v;
  }, z.enum(names));

type Camel<S extends string> = S extends `${infer H}_${infer T}` ? `${H}${Capitalize<Camel<T>>}` : S;

/// A decoded struct's fields under their camelCase names (`admin_user` → `adminUser`), unset ones left out.
export const camel = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k.replace(/_(.)/g, (_, c: string) => c.toUpperCase()), v]),
  ) as { [K in keyof T as Camel<K & string>]?: Exclude<T[K], undefined> };

/// A `u16`: an integer from 0 to 65535; a float is refused.
export const u16 = z.bigint().min(0n).max(65535n).transform(Number);

/// A value serde reads with `FromStr`: a string that `fromText` accepts, decoded to what it returns.
export const fromString = <T>(fromText: (text: string) => T | null, what: string) =>
  z.string().transform((text, ctx) => {
    const value = fromText(text);
    if (value !== null) return value;
    ctx.addIssue({ code: "custom", message: `invalid ${what} syntax` });
    return z.NEVER;
  });

/// A serde struct for the writer: its fields print in this order.
export class TomlStruct {
  readonly entries: [string, unknown][];

  constructor(fields: Iterable<readonly [string, unknown]> | Record<string, unknown>) {
    this.entries = Symbol.iterator in fields ? [...fields].map(([k, v]) => [k, v]) : Object.entries(fields);
  }
}

const byBytes = ([a]: [string, unknown], [b]: [string, unknown]) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/// Tables and maps in key byte order, `TomlStruct` fields in theirs, `null` and `undefined` left out.
function ordered(value: unknown): unknown {
  if (Object.is(value, -0)) return NEGATIVE_ZERO;
  if (Array.isArray(value)) return value.map(ordered);
  let entries: [string, unknown][];
  if (value instanceof TomlStruct) entries = value.entries;
  else if (value instanceof Map) entries = [...(value as Map<string, unknown>)].toSorted(byBytes);
  else if (isTable(value)) entries = Object.entries(value).toSorted(byBytes);
  else return value;
  const out: Table = {};
  const keys = entries.filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => {
    Object.defineProperty(out, k, { value: ordered(v), enumerable: true, writable: true, configurable: true });
    return k;
  });
  // A JS object lists integer-like keys first; the proxy keeps the byte order.
  return new Proxy(out, { ownKeys: () => keys });
}

/// smol-toml writes a float `-0` as `0.0`, so `-0` goes through it as this private-use string and is put back.
const NEGATIVE_ZERO = "\uE000omz:-0.0\uE000";

/// `toml::to_string`: `bigint` writes as an integer and `number` as a float; an empty document is "".
/// A float `-0` is written `-0.0`, as the crate wrote it.
export const toTomlString = (value: unknown): string =>
  stringify(ordered(value), { numbersAsFloat: true })
    .replaceAll(`"${NEGATIVE_ZERO}"`, "-0.0")
    .replace(/^(\[.*\]\n)(?=\[)/gm, "$1\n")
    .replace(/^\n$/, "");
