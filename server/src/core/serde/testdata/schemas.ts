// The zod twins of the Rust types in the serde probe (testdata/oracle.json was made with them).

import { z } from "zod";

import { jsonText } from "../../json.ts";
import {
  bool,
  char,
  datetime,
  f32,
  f64Num,
  i8,
  i16,
  i32,
  i64,
  ipAddr,
  naiveDate,
  SerdeError,
  serde,
  u8,
  u16,
  u32,
  u64,
  usize,
  isize,
  i64Exact,
  isizeExact,
  pathBuf,
  u64Exact,
  usizeExact,
  uuid,
} from "../index.ts";

const named = <S extends z.ZodType>(name: string, schema: S): S => serde(schema, { name });

const Kind = named("Kind", z.enum(["alpha", "beta_gamma"]));
const Dotted = named("Dotted", z.enum(["chat.direct", "notify.test"]));
const Lone = named("Lone", z.enum(["only"]));
const Inner = named("Inner", z.object({ id: uuid(), tags: z.array(z.string()) }));
const one = (v: z.ZodType) => named("One", z.object({ v }));
const FlatInner = named("FlatInner", z.object({ b: z.string(), c: u32().nullish() }));
const opt = <S extends z.ZodType>(s: S) => s.nullish();

const BlockOp = named(
  "BlockOp",
  z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("append"), blocks: opt(z.array(z.unknown())), markdown: opt(z.string()) }),
    z.strictObject({
      op: z.literal("insert_after"),
      block_id: z.string(),
      blocks: opt(z.array(z.unknown())),
      markdown: opt(z.string()),
    }),
    z.strictObject({ op: z.literal("delete"), block_id: z.string() }),
    z.strictObject({ op: z.literal("set_attrs"), block_id: z.string(), attrs: z.record(z.string(), z.unknown()) }),
    z.strictObject({ op: z.literal("replace_text"), block_id: z.string(), find: z.string(), replace: z.string() }),
  ]),
);

const Shape = named(
  "Shape",
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("Circle"), r: f64Num() }),
    z.object({ type: z.literal("Square"), side: u32(), label: opt(z.string()) }),
    z.object({ type: z.literal("Dot") }),
  ]),
);

const Either = named("Either", z.union([u32(), z.string(), z.object({ a: u32() })]));

const Adj = serde(
  named(
    "Adj",
    z.discriminatedUnion("t", [
      z.object({ t: z.literal("A") }),
      z.object({ t: z.literal("B"), c: u32() }),
      z.object({ t: z.literal("C"), c: named("C", z.object({ x: z.string() })) }),
    ]),
  ),
  { tag: "t", content: "c" },
);

const Ext = serde(
  z.union([
    z.literal("Unit"),
    z.strictObject({ New: u32() }),
    z.strictObject({ Rec: named("Rec", z.object({ x: z.string(), y: opt(u32()) })) }),
  ]),
  { external: true, name: "Ext" },
);

const HookOp = serde(z.unknown(), {
  custom: (value) => {
    const op = (value as { op?: unknown } | null)?.op;
    if (op === "ok") return value;
    throw SerdeError.custom(`bad op ${op === undefined ? "" : jsonText(op)}`);
  },
});

const Role = named("Role", z.enum(["view", "comment", "edit", "admin"]));
const Two = named("Two", z.enum(["a", "b"]));
const nonempty = serde(z.string(), {
  check: (s) => {
    if (s === "") throw SerdeError.custom("empty");
    return s;
  },
});
const Checked = named("Checked", z.object({ name: nonempty, n: u32() }));

const DInner = serde(z.object({ a: z.string() }), { name: "DInner", default: true });
const Seq2 = named("Seq2", z.object({ a: u32(), b: z.string() }));
type NodeT = { name: string; kind: string; kids: NodeT[] };
const NodeSchema: z.ZodType<NodeT> = z.lazy(() =>
  named("Node", z.object({ name: z.string(), kind: named("NKind", z.enum(["dir", "file"])), kids: z.array(NodeSchema) })),
);

const hookOpt = (v: string | null | undefined): string => (v === undefined || v === null ? "hook:null" : `hook:${v}`);
const hookStr = (v: string): string => `hook:${v}`;


// rustls-acme 0.15.4's `Auth` (third set): `ChallengeType` with `#[serde(other)] Unknown`.
const ChallengeType = serde(z.enum(["http-01", "dns-01", "tls-alpn-01", "unknown"]), { name: "ChallengeType", other: "unknown" });
const Problem = named("Problem", z.object({ type: opt(z.string()), detail: opt(z.string()) }));
const Challenge = named(
  "Challenge",
  z.object({ type: ChallengeType, url: z.string(), token: serde(z.string(), { default: true }), error: opt(Problem) }),
);
const Identifier = serde(named("Identifier", z.discriminatedUnion("type", [z.object({ type: z.literal("dns"), value: z.string() })])), {
  tag: "type",
  content: "value",
});
const Auth = named(
  "Auth",
  z.object({
    status: named("AuthStatus", z.enum(["pending", "valid", "invalid", "revoked", "expired", "deactivated"])),
    identifier: Identifier,
    challenges: z.array(Challenge),
  }),
);
const NKind = named("NKind", z.enum(["dir", "file"]));
const Tree: z.ZodType = z.lazy(() =>
  named("Tree", z.object({ name: z.string(), kind: opt(NKind), tags: z.array(NKind), kids: z.record(z.string(), Tree), next: opt(Tree) })),
);
const TreeG = named("Tree", z.object({
  name: z.string(),
  kind: opt(NKind),
  tags: z.array(NKind),
  get kids() {
    return z.record(z.string(), TreeG);
  },
  get next() {
    return opt(TreeG);
  },
}));
const MB = named("MB", z.discriminatedUnion("t", [
  z.object({ t: z.literal("leaf"), v: u32() }),
  z.object({
    t: z.literal("more"),
    get a(): z.ZodArray<z.ZodType> {
      return z.array(MA);
    },
  }),
]));
const MA: z.ZodType = named("MA", z.object({ k: NKind, b: opt(z.lazy(() => MB)) }));
const GT = named("GT", z.object({
  n: u32(),
  get next() {
    return opt(GT);
  },
  get up() {
    return opt(GT);
  },
  get kids() {
    return z.array(GU);
  },
}));
const GU = named("GU", z.discriminatedUnion("k", [
  z.object({ k: z.literal("leaf") }),
  z.object({
    k: z.literal("node"),
    get t() {
      return GT;
    },
  }),
]));

export const schemas: Record<string, z.ZodType> = {
  GT,
  Auth,
  ChallengeType,
  QOther: named("QOther", z.object({ t: ChallengeType, o: opt(ChallengeType) })),
  QStr: named("QStr", z.object({ q: z.string() })),
  Tree,
  TreeG,
  MA,
  W1: named("W1", z.object({ x: z.string().nullish(), n: u32() })),
  W2: named("W2", z.object({ x: serde(z.string().nullish().transform(hookOpt), { default: true }), n: u32() })),
  W3: named("W3", z.object({ x: z.string().nullish().transform(hookOpt), n: u32() })),
  W4: named("W4", z.object({ x: serde(z.string().transform(hookStr), { default: true }), n: u32() })),
  W5: named("W5", z.object({ x: z.string().transform(hookStr), n: u32() })),
  DInner,
  DOuter: named("DOuter", z.object({ m: DInner })),
  FOuter: named("FOuter", z.object({ m: serde(DInner, { fieldDefault: true }) })),
  SOuter: named("SOuter", z.object({ s: serde(Seq2.nullish(), { default: true }) })),
  Node: NodeSchema,
  PB: named("PB", z.object({ p: pathBuf() })),
  Ex: named("Ex", z.object({ i: i64Exact(), u: u64Exact(), n: opt(usizeExact()), m: opt(isizeExact()) })),
  RoleBody: named("RoleBody", z.object({ role: Role })),
  TwoBody: named("TwoBody", z.object({ t: Two, l: Lone })),
  Checked,
  CheckedList: named("CheckedList", z.object({ items: z.array(Checked), tail: opt(u32()) })),
  Norm: named(
    "Norm",
    z.object({ id: uuid(), at: datetime(), day: naiveDate(), ip: ipAddr(), c: char(), u: u64(), i: i64() }),
  ),
  IpT: ipAddr(),
  DateT: naiveDate(),
  CharT: char(),
  U64T: u64(),
  VecU8: z.array(u8()),
  MapU8: z.record(z.string(), u8()),
  MapNumKey: z.record(u32(), z.string()),
  Hooked: named("Hooked", z.object({ ops: z.array(HookOp), one: opt(HookOp) })),
  NewRole: named(
    "NewRole",
    z.object({ name: z.string(), description: serde(z.string(), { default: true }), permissions: z.array(z.string()) }),
  ),
  UserQuery: named("UserQuery", z.object({ search: opt(z.string()), first: opt(u32()), max: opt(u32()) })),
  USizeQ: named("USizeQ", z.object({ n: opt(usize()), i: opt(isize()) })),
  Adj,
  ExtBody: named("ExtBody", z.object({ e: Ext })),
  CurDtU: z.tuple([datetime(), uuid()]),
  CurI64U: z.tuple([i64(), uuid()]),
  CurStrI64: z.tuple([z.string(), i64()]),
  UuidT: uuid(),
  DateTimeT: datetime(),
  I64T: i64(),
  Basic: named(
    "Basic",
    z.object({
      name: z.string(),
      count: u32(),
      flag: bool(),
      ratio: f64Num(),
      id: uuid(),
      opt: opt(i64()),
      tags: z.array(z.string()),
    }),
  ),
  Nested: named(
    "Nested",
    z.object({
      inner: Inner,
      list: z.array(Inner),
      map: z.record(z.string(), u32()),
      kind: Kind,
      kinds: z.array(Kind),
      maybe: opt(Inner),
    }),
  ),
  Strict: named("Strict", z.strictObject({ name: z.string(), count: opt(u32()) })),
  StrictOne: named("StrictOne", z.strictObject({ a: z.string() })),
  StrictNone: named("StrictNone", z.strictObject({})),
  Empty: named("Empty", z.object({})),
  StrictTwo: named("StrictTwo", z.strictObject({ a: z.string(), b: opt(u32()) })),
  One_u8: one(u8()),
  One_u16: one(u16()),
  One_u32: one(u32()),
  One_u64: one(u64()),
  One_i8: one(i8()),
  One_i16: one(i16()),
  One_i32: one(i32()),
  One_i64: one(i64()),
  One_f32: one(f32()),
  One_f64: one(f64Num()),
  One_bool: one(z.boolean()),
  One_string: one(z.string()),
  One_uuid: one(uuid()),
  One_unit: one(z.null()),
  One_opt_u32: one(opt(u32())),
  One_vec_u32: one(z.array(u32())),
  One_value: one(z.unknown()),
  One_map: one(z.record(z.string(), z.string())),
  One_kind: one(Kind),
  Defs: named(
    "Defs",
    z.object({
      s: serde(z.string(), { default: true }),
      n: serde(u32(), { default: true }),
      b: serde(z.boolean(), { default: true }),
      v: serde(z.array(u32()), { default: true }),
      o: opt(z.string()),
      req: u32(),
    }),
  ),
  SettingsChange: serde(
    z.strictObject({
      check: opt(bool()),
      check_every_hours: opt(u8()),
      auto_install: opt(bool()),
      window: opt(z.string()),
    }),
    { name: "SettingsChange", default: true },
  ),
  UpdatePerson: named(
    "UpdatePerson",
    z.strictObject({
      name: opt(z.string()),
      title: opt(z.string()),
      department_id: serde(opt(uuid()), { doubleOption: true }),
      manager_id: serde(opt(uuid()), { doubleOption: true }),
      phone: opt(z.string()),
      start_date: opt(naiveDate()),
    }),
  ),
  RoomCreate: named(
    "RoomCreate",
    z.strictObject({
      title: z.string(),
      slug: opt(z.string()),
      starts_at: opt(datetime()),
      ends_at: opt(datetime()),
      guests_allowed: opt(z.boolean()),
    }),
  ),
  OpsIn: named("OpsIn", z.strictObject({ ops: z.array(BlockOp), base_rev: opt(i64()) })),
  BlockOps: z.array(BlockOp),
  BlockOp,
  ShapeBody: named("ShapeBody", z.object({ shape: Shape })),
  Shape,
  UBody: named("UBody", z.object({ e: Either })),
  Either,
  Flat: named("Flat", z.object({ a: u32(), rest: serde(FlatInner, { flatten: true }) })),
  FlatDeny: named("FlatDeny", z.strictObject({ a: u32(), rest: serde(FlatInner, { flatten: true }) })),
  FlatMap: named("FlatMap", z.object({ a: u32(), extra: serde(z.record(z.string(), z.unknown()), { flatten: true }) })),
  WithValue: named("WithValue", z.object({ data: z.unknown(), more: opt(z.unknown()) })),
  Value: z.unknown(),
  Pair: named("Pair", z.object({ p: z.tuple([z.string(), u32()]) })),
  Chars: named("Chars", z.object({ c: char() })),
  Ip: named("Ip", z.object({ addr: ipAddr() })),
  Units: named("Units", z.object({ k: Kind, d: Dotted, l: opt(Lone) })),
  Deep: named("Deep", z.object({ v: z.array(z.array(u32())), m: z.record(z.string(), z.array(u32())) })),
  Big: named("Big", z.object({ u: u64(), i: i64() })),
  Dates: named("Dates", z.object({ at: datetime(), day: opt(naiveDate()) })),
  Renamed: named("Renamed", z.object({ type: z.string(), $schema: serde(opt(z.string()), { default: true }) })),
  VecU32: z.array(u32()),
  MapSS: z.record(z.string(), z.string()),
  PairsSS: z.array(z.tuple([z.string(), z.string()])),
  U32: u32(),
  Str: z.string(),
  OptU32: opt(u32()),
  Kind,
  ListQuery: named("ListQuery", z.object({ limit: opt(u32()), cursor: opt(z.string()) })),
  QAll: named(
    "QAll",
    z.object({
      s: z.string(),
      n: u32(),
      i: opt(i64()),
      b: opt(bool()),
      f: opt(f64Num()),
      u: opt(uuid()),
      k: opt(Kind),
      c: opt(char()),
    }),
  ),
  QStrict: named("QStrict", z.strictObject({ q: z.string(), limit: opt(u32()) })),
  QVec: named("QVec", z.object({ v: z.array(z.string()) })),
  QDefault: named(
    "QDefault",
    z.object({
      all: serde(z.boolean(), { default: true }),
      page: opt(u8()),
      small: opt(i8()),
      big: opt(u64()),
      f32v: opt(f32()),
    }),
  ),
  QFlat: named(
    "QFlat",
    z.object({ a: opt(z.string()), inner: serde(named("QFlatInner", z.object({ n: u32() })), { flatten: true }) }),
  ),
  QFlatMap: named("QFlatMap", z.object({ a: opt(u32()), rest: serde(z.record(z.string(), z.string()), { flatten: true }) })),
  Verbosity: named("Verbosity", z.object({ verbose: opt(bool()) })),
  SearchQuery: named("SearchQuery", z.object({ q: z.string(), project: opt(z.string()), limit: opt(u32()) })),
};
