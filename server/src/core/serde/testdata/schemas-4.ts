// The zod twins of the fourth probe set's Rust types (testdata/oracle-4.json).
// The first is omz-platform's `Field`.
// Its `#[serde(flatten)] kind: FieldKind` is an internally tagged enum holding itself.
// The others recurse through untagged, adjacently, externally and internally tagged enums, maps, sequences and options.
// Each is also reached through a flattened copy first.

import { z } from "zod";

import { f64Num, i64Exact, serde, u8, u32, value } from "../index.ts";
import { conv } from "../schema.ts";

const named = <S extends z.ZodType>(name: string, schema: S): S => serde(schema, { name });
/// `#[serde(default)] Option<T>`.
const dflt = <S extends z.ZodType>(schema: S) => serde(schema.nullish(), { default: true });
const opt = <S extends z.ZodType>(schema: S) => schema.nullish();

/// A fresh copy of the platform types.
/// Each test type gets its own, so the order its types are first built in is the one under test.
function platform() {
  const Sequence = named(
    "PSequence",
    z.object({ format: z.string(), pad: u8().default(0), start: i64Exact().default(1n) }).strict(),
  );
  const FieldKind: z.ZodType = named(
    "PFieldKind",
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("string"), max: dflt(u32()), sequence: dflt(Sequence) }),
      z.object({ type: z.literal("text"), max: dflt(u32()) }),
      z.object({ type: z.literal("integer"), min: dflt(i64Exact()), max: dflt(i64Exact()) }),
      z.object({ type: z.literal("number"), min: dflt(f64Num()), max: dflt(f64Num()) }),
      z.object({ type: z.literal("boolean") }),
      z.object({ type: z.literal("date") }),
      z.object({ type: z.literal("datetime") }),
      z.object({ type: z.literal("enum"), values: z.array(z.string()) }),
      z.object({ type: z.literal("ref"), to: z.string() }),
      z.object({ type: z.literal("person") }),
      z.object({ type: z.literal("json") }),
      z.object({ type: z.literal("array"), items: z.lazy(() => FieldKind) }),
    ]),
  );
  const Field = named(
    "PField",
    z.object({
      kind: serde(FieldKind, { flatten: true }),
      title: dflt(z.string()),
      description: dflt(z.string()),
      required: z.boolean().default(false),
      default: dflt(value()),
      from: dflt(z.string()),
    }),
  );
  const FB = named("PFB", z.object({ f: Field }));
  const Spec = named(
    "PSpec",
    z
      .object({ title: z.string(), description: z.string().default(""), fields: z.record(z.string(), Field) })
      .strict(),
  );
  return { FieldKind, Field, FB, Spec };
}

/// `PFB` with `FieldKind` itself built before the flattened copy.
function kindFirst(): z.ZodType {
  const p = platform();
  conv(p.FieldKind, "text");
  return p.FB;
}

function untagged() {
  const RU: z.ZodType = serde(
    z.union([
      u32(),
      z.object({ kids: z.array(z.lazy(() => RU)), label: z.string() }),
      z.object({ inner: z.lazy(() => RU) }),
    ]),
    { name: "RU", untagged: true },
  );
  const RUF = named("RUF", z.object({ flatU: serde(RU, { flatten: true }), note: opt(z.string()) }));
  return { RU, RUB: named("RUB", z.object({ f: RUF, more: opt(z.array(RU)) })) };
}

function adjacent() {
  const RA: z.ZodType = serde(
    z.discriminatedUnion("t", [
      z.object({ t: z.literal("leaf"), c: u32() }),
      z.object({ t: z.literal("node"), c: z.lazy(() => RA) }),
      z.object({ t: z.literal("many"), c: z.array(z.lazy(() => RA)) }),
      z.object({ t: z.literal("obj"), c: z.object({ next: z.lazy(() => RA), n: u32() }) }),
      z.object({ t: z.literal("stop") }),
    ]),
    { name: "RA", tag: "t", content: "c" },
  );
  const RAF = named("RAF", z.object({ flatA: serde(RA, { flatten: true }), x: opt(u32()) }));
  return { RA, RAB: named("RAB", z.object({ f: RAF })) };
}

function external() {
  const RE: z.ZodType = serde(
    z.union([
      z.literal("Leaf"),
      z.object({ Val: u32() }).strict(),
      z.object({ Node: z.lazy(() => RE) }).strict(),
      z.object({ Obj: z.object({ next: z.lazy(() => RE) }) }).strict(),
      z.object({ List: z.array(z.lazy(() => RE)) }).strict(),
    ]),
    { name: "RE", external: true },
  );
  return named("REB", z.object({ e: RE, m: opt(z.record(z.string(), RE)) }));
}

function tagged() {
  const RT: z.ZodType = named(
    "RT",
    z.discriminatedUnion("k", [
      z.object({ k: z.literal("leaf"), v: u32() }),
      z.object({ k: z.literal("map"), m: z.record(z.string(), z.lazy(() => RT)) }),
      z.object({ k: z.literal("seq"), s: z.array(z.lazy(() => RT)) }),
      z.object({ k: z.literal("opt"), o: opt(z.lazy(() => RT)) }),
      z.object({ k: z.literal("inner"), f: z.lazy(() => RTF) }),
      z.object({ k: z.literal("unit") }),
    ]),
  );
  const RTF: z.ZodType = named("RTF", z.object({ flatT: serde(RT, { flatten: true }), x: opt(u32()) }));
  return { RT, RTB: named("RTB", z.object({ f: RTF, list: opt(z.array(RTF)) })) };
}

function denied() {
  const RD: z.ZodType = serde(
    z.discriminatedUnion("k", [
      z.object({ k: z.literal("leaf"), v: u32() }),
      z.object({ k: z.literal("node"), kids: z.array(z.lazy(() => RD)) }),
    ]),
    { name: "RD", denyUnknownFields: true },
  );
  const RDF = named("RDF", z.object({ flatD: serde(RD, { flatten: true }), x: opt(u32()) }));
  return { RD, RDB: named("RDB", z.object({ f: RDF })) };
}

/// `Option<Box<RONode>>` as a lazy option, read through another option wrapper.
const ROpt: z.ZodType = z.lazy(() => named("RONode", z.object({ n: u32(), next: ROpt })).nullish());

/// The keys of flattened fields above: the output nests them, Rust's `Serialize` writes them inline.
export const FLATTENED = new Set(["kind", "flatU", "flatA", "flatT", "flatD"]);

export const schemas4: Record<string, z.ZodType> = {
  PFB: platform().FB,
  PFBk: kindFirst(),
  PKind: platform().FieldKind,
  PField: platform().Field,
  PSpec: platform().Spec,
  PFields: z.array(platform().Field),
  RUB: untagged().RUB,
  RU: untagged().RU,
  RAB: adjacent().RAB,
  RA: adjacent().RA,
  REB: external(),
  RTB: tagged().RTB,
  RT: tagged().RT,
  RDB: denied().RDB,
  RD: denied().RD,
  ROB: named("ROB", z.object({ r: ROpt.optional() })),
};
