// The scanner's reader against Yjs, the engine this server applies updates with.
// Each place where Yjs reads or applies bytes differently from yrs 0.28 is refused as malformed, one test per case.
// Such a refusal comes after every refusal of yrs's own.
// The serde_json acceptance and yrs's var int rules, which the reader mirrors, are tested too.

import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

import { Depths, type Refusal } from "../depth.ts";
import { applyUpdateLocal } from "../ydoc.ts";

class Bytes {
  data: number[] = [];

  u8(...b: number[]): this {
    this.data.push(...b);
    return this;
  }

  varU(n: number): this {
    let v = n;
    while (v > 0x7f) {
      this.data.push(0x80 | (v % 128));
      v = Math.floor(v / 128);
    }
    this.data.push(v);
    return this;
  }

  string(s: string): this {
    const utf8 = new TextEncoder().encode(s);
    return this.varU(utf8.length).u8(...utf8);
  }

  done(): Uint8Array {
    return Uint8Array.from(this.data);
  }
}

const STRING = 4;
const TYPE = 7;
const ANY = 8;

/** An item in root `name` (no origin): info, parent info 1, the root name, then the content body. */
function rootItem(info: number, name: string, body: number[]): number[] {
  return new Bytes().u8(info).varU(1).string(name).u8(...body).data;
}

/** One client's raw blocks from `clock`, then a raw delete set (default empty). */
function update(client: number, clock: number, blocks: number[][], ds: number[] = [0]): Uint8Array {
  const b = new Bytes().varU(1).varU(blocks.length).varU(client).varU(clock);
  for (const block of blocks) b.u8(...block);
  return b.u8(...ds).done();
}

const str = (s: string): number[] => new Bytes().string(s).data;
const malformed = (what: string): Refusal => ({ kind: "Malformed", what });

/** Client block lists `[client, clock, blocks]` in order, then an empty delete set. */
function lists(...l: [number, number, number[][]][]): Uint8Array {
  const u = new Bytes().varU(l.length);
  for (const [client, clock, blocks] of l) {
    u.varU(blocks.length).varU(client).varU(clock);
    for (const block of blocks) u.u8(...block);
  }
  return u.u8(0).done();
}

/** JSON text of `levels` nested arrays around a 1. */
function nested(levels: number): string {
  return `${"[".repeat(levels)}1${"]".repeat(levels)}`;
}

/** An embed (content 5) of `json` in root `t`. */
function embed(json: string): Uint8Array {
  return update(9, 0, [rootItem(5, "t", str(json))]);
}

function admit(bytes: Uint8Array, depths = new Depths()): Refusal | null {
  return depths.admit([bytes]);
}

/** What Yjs makes of the bytes: the decoded structs, or the error it throws. */
function yjsRead(bytes: Uint8Array): ReturnType<typeof Y.decodeUpdate> | Error {
  try {
    return Y.decodeUpdate(bytes);
  } catch (e) {
    return e as Error;
  }
}

/** A doc holding one string "abc" of client 5 in root `t` (clocks 0..2). */
function docWithAbc(): [Y.Doc, Depths] {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const u = update(5, 0, [rootItem(STRING, "t", str("abc"))]);
  Y.applyUpdate(doc, u);
  const depths = new Depths();
  expect(depths.record(u)).toBeNull();
  return [doc, depths];
}

describe("room depth wire: where Yjs reads differently", () => {
  test("legacy json content is refused", () => {
    // yrs reads len + 1 = 1 string here; Yjs reads none and then misreads the rest
    const bytes = update(9, 0, [rootItem(2, "a", [0, ...str("1")])]);
    expect(admit(bytes)).toEqual(malformed("legacy JSON content"));
    const yjs = yjsRead(bytes);
    expect(yjs instanceof Error || yjs.structs[0]?.length !== 1).toBe(true);
    // one string that Yjs reads whole, where yrs reads two
    const one = update(9, 0, [rootItem(2, "a", [1, ...str("1")])]);
    const read = yjsRead(one);
    expect(read instanceof Error ? -1 : (read.structs[0]?.length ?? -1)).toBe(1);
    expect(admit(one)).toEqual(malformed("unreadable update"));
  });

  test("an xml hook is refused", () => {
    // yrs reads no name after type ref 5; Yjs reads a key string
    const bytes = update(9, 0, [rootItem(TYPE, "x", [5])]);
    expect(admit(bytes)).toEqual(malformed("an XML hook"));
    expect(yjsRead(bytes)).toBeInstanceOf(Error);
    // a hook with a name reads whole in Yjs, and is refused as yrs refuses it
    const named = update(9, 0, [rootItem(TYPE, "x", [5, ...str("h")])]);
    const yjs = yjsRead(named);
    expect(yjs instanceof Error ? null : ((yjs.structs[0] as Y.Item).content as Y.ContentType).type).toBeInstanceOf(
      Y.XmlHook,
    );
    expect(admit(named)).toEqual(malformed("an XML hook"));
  });

  test("a var uint past 32 bits is refused", () => {
    // the string length 2^32 + 3 wraps to 3 in yrs (it reads "abc"); lib0 reads 2^32 + 3
    const len = [0x83, 0x80, 0x80, 0x80, 0x10];
    const bytes = update(9, 0, [[STRING, 1, ...str("t"), ...len, 0x61, 0x62, 0x63]]);
    expect(admit(bytes)).toEqual(malformed("a number that does not fit 32 bits"));
    expect(yjsRead(bytes)).toBeInstanceOf(Error);
    // a longer encoding of a value that fits reads the same in both, and is taken
    const padded = update(9, 0, [[STRING, 1, ...str("t"), 0x83, 0x80, 0x80, 0x80, 0x00, 0x61, 0x62, 0x63]]);
    expect(admit(padded)).toBeNull();
    expect(yjsRead(padded)).not.toBeInstanceOf(Error);
    // clocks are 32-bit in yrs: a struct or a delete range ending past 2^32 - 1 is refused, though Yjs reads it
    const late = update(9, 0xffff_ffff, [rootItem(STRING, "t", str("ab"))]);
    const range = update(9, 0, [rootItem(STRING, "t", str("a"))], [1, 9, 1, ...new Bytes().varU(0xffff_ffff).data, 2]);
    for (const [past, what] of [
      [late, "clock overflow"],
      [range, "delete range overflow"],
    ] as const) {
      expect(yjsRead(past)).not.toBeInstanceOf(Error);
      expect(admit(past)).toEqual(malformed(what));
    }
    // one ending at 2^32 - 1 is read, and waits for the clocks before it
    expect(admit(update(9, 0xffff_fffe, [rootItem(STRING, "t", str("a"))]))).toEqual({ kind: "Missing" });
  });

  test("a client id past 64 bits is refused", () => {
    // 5 + 2^64: yrs drops bit 64 and reads client 5; lib0 reads another number
    const client = [0x85, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02];
    const bytes = new Bytes().varU(1).varU(1).u8(...client).varU(0).u8(...rootItem(STRING, "t", str("a"))).u8(0).done();
    expect(admit(bytes)).toEqual(malformed("client id over 53 bits"));
    const yjs = yjsRead(bytes);
    expect(yjs instanceof Error || yjs.structs[0]?.id.client !== 5).toBe(true);
  });

  test("an any length past 64 bits is refused", () => {
    // an array of 2^64 values: yrs reads it empty, lib0 tries to read them all
    const len = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02];
    const bytes = update(9, 0, [rootItem(ANY, "a", [1, 117, ...len])]);
    expect(admit(bytes)).toEqual(malformed("a number that does not fit 64 bits"));
    expect(yjsRead(bytes)).toBeInstanceOf(Error);
  });

  test("an integer past 64 bits is refused", () => {
    // 5 + 2^64 as a var int: yrs keeps 5, which is a colspan it judges in range; lib0 keeps the whole number
    const n = [0x85, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x04];
    const bytes = update(9, 0, [rootItem(ANY, "a", [1, 125, ...n])]);
    expect(admit(bytes)).toEqual(malformed("an integer that does not fit 64 bits"));
    const yjs = yjsRead(bytes);
    expect(yjs instanceof Error || (yjs.structs[0] as Y.Item).content.getContent()[0] !== 5).toBe(true);
    // up to 2^63 - 1 both read the same number
    const fits = [0x85, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01];
    expect(admit(update(9, 0, [rootItem(ANY, "a", [1, 125, ...fits])]))).toBeNull();
  });

  test("an item with an unused info bit is refused", () => {
    // yrs reads content kind 4 from the low 4 bits; Yjs takes 5 bits (20) and has no reader for it
    const bytes = update(9, 0, [rootItem(STRING | 0x10, "t", str("a"))]);
    expect(admit(bytes)).toEqual(malformed("an item with an unknown flag"));
    expect(yjsRead(bytes)).toBeInstanceOf(Error);
  });

  test("an empty item is refused", () => {
    // yrs drops an empty string or an Any of no values; Yjs integrates a zero-length struct
    for (const empty of [rootItem(STRING, "t", str("")), rootItem(ANY, "a", [0])]) {
      const bytes = update(9, 0, [empty, rootItem(STRING, "t", str("a"))]);
      expect(admit(bytes)).toEqual(malformed("an empty item"));
      const yjs = yjsRead(bytes);
      expect(yjs instanceof Error ? -1 : (yjs.structs[0]?.length ?? -1)).toBe(0);
      // after the client's last struct, Yjs's struct search fails once the structs are integrated
      const last = update(9, 0, [rootItem(STRING, "t", str("a")), empty]);
      expect(admit(last)).toEqual(malformed("an empty item"));
      expect(yjsRead(last)).not.toBeInstanceOf(Error);
      const doc = new Y.Doc();
      expect(() => Y.applyUpdate(doc, last)).toThrow();
      expect(doc.getText("t").toString()).toBe("a");
    }
  });

  test("an empty delete range is refused", () => {
    const ds = [1, 9, 1, 7, 0];
    const bytes = update(9, 0, [rootItem(STRING, "t", str("a"))], ds);
    expect(admit(bytes)).toEqual(malformed("an empty delete range"));
    // Yjs reads it, re-encodes it as pending and throws after the structs were applied
    expect(yjsRead(bytes)).not.toBeInstanceOf(Error);
    const doc = new Y.Doc();
    expect(() => Y.applyUpdate(doc, bytes)).toThrow();
    expect(doc.getText("t").toString()).toBe("a");
  });

  test("a held element referring to content the document lacks is refused", () => {
    const [doc, depths] = docWithAbc();
    // clock 2 of client 5 is held; resent with a right origin in a client nobody has
    const unknown = new Bytes().u8(STRING | 0x40).varU(77).varU(0).string("c").data;
    const bytes = update(5, 2, [unknown]);
    expect(admit(bytes, depths)).toEqual(malformed("an element the document holds refers to content it lacks"));
    Y.applyUpdate(doc, bytes);
    // Yjs keeps it waiting (yrs skipped it)
    expect(doc.store.pendingStructs).not.toBeNull();
    // and its own client's content past what the document holds throws
    const [doc2, depths2] = docWithAbc();
    const forward = new Bytes().u8(STRING | 0x40).varU(5).varU(9).string("c").data;
    const ahead = update(5, 2, [forward]);
    expect(admit(ahead, depths2)).toEqual(malformed("an element the document holds refers to content it lacks"));
    expect(() => Y.applyUpdate(doc2, ahead)).toThrow();
  });

  test("an empty gc block past the clocks is refused", () => {
    const [doc, depths] = docWithAbc();
    const past = update(5, 9, [[0, 0]]);
    expect(admit(past, depths)).toEqual(malformed("an empty block past the document's clocks"));
    Y.applyUpdate(doc, past);
    expect(doc.store.pendingStructs).not.toBeNull();
    // at the end of the clocks yrs ignores it, and so does the room's engine
    const [doc2, depths2] = docWithAbc();
    const atEnd = update(5, 3, [[0, 0]]);
    expect(admit(atEnd, depths2)).toBeNull();
    applyUpdateLocal(doc2, atEnd);
    expect(doc2.store.pendingStructs).toBeNull();
    expect(doc2.getText("t").toString()).toBe("abc");
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, Y.encodeStateAsUpdate(doc2));
    expect(loaded.getText("t").toString()).toBe("abc");
    // before the end of the clocks too
    expect(admit(update(5, 1, [[0, 0]]), depths2)).toBeNull();
  });

  test("content and an empty gc block apply, and the snapshot loads", () => {
    const after = update(9, 0, [rootItem(STRING, "t", str("a")), [0, 0]]);
    const between = update(9, 1, [rootItem(STRING, "t", str("b")), [0, 0], rootItem(STRING, "t", str("c"))]);
    const depths = new Depths();
    expect(depths.admit([after, between])).toBeNull();
    const doc = new Y.Doc();
    for (const bytes of [after, between]) {
      applyUpdateLocal(doc, bytes);
    }
    expect(doc.store.pendingStructs).toBeNull();
    // each item has no origin, so it lands at the start of the text
    expect(doc.getText("t").toString()).toBe("cba");
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, Y.encodeStateAsUpdate(doc));
    expect(loaded.getText("t").toString()).toBe("cba");
  });

  test("a continued element placed apart from its stored part is refused", () => {
    // root `a` holds an array (client 5 clock 0) and root `t` the text "ab" (clocks 1..2)
    const doc = new Y.Doc();
    doc.clientID = 1;
    const base = update(5, 0, [rootItem(TYPE, "a", [0]), rootItem(STRING, "t", str("ab"))]);
    Y.applyUpdate(doc, base);
    const depths = new Depths();
    expect(depths.record(base)).toBeNull();
    // "abcd" from clock 1 again, inside the array: Yjs puts "cd" there but writes it as following "b" at depth 0.
    // The index would understate it.
    const apart = new Bytes().u8(STRING).varU(0).varU(5).varU(0).string("abcd").data;
    expect(admit(update(5, 1, [apart]), depths)).toEqual(
      malformed("a continued element placed apart from what the document holds of it"),
    );
    // the same continuation where the stored part lies is taken
    const along = rootItem(STRING, "t", str("abcd"));
    expect(admit(update(5, 1, [along]), depths)).toBeNull();
    Y.applyUpdate(doc, update(5, 1, [along]));
    expect(doc.getText("t").toString()).toBe("abcd");
  });

  test("a refusal of yrs comes before a divergence", () => {
    // legacy JSON content in a client listed twice
    const json = rootItem(2, "a", [0, ...str("1")]);
    const twice = new Bytes().varU(2).varU(1).varU(9).varU(0).u8(...json).varU(1).varU(9).varU(1).u8(...json).u8(0);
    expect(admit(twice.done())).toEqual(malformed("a client listed twice"));
    // across a batch, a later update's yrs refusal wins over an earlier divergence
    const deep = update(10, 0, [rootItem(ANY, "a", [1, ...Array.from({ length: 200 }, () => [117, 1]).flat(), 126])]);
    const named = update(9, 0, [rootItem(TYPE, "x", [5, ...str("h")])]);
    expect(new Depths().admit([named, deep])).toEqual({ kind: "TooDeep", depth: 129 });
    const hook = update(9, 0, [rootItem(TYPE, "x", [5])]);
    expect(new Depths().admit([hook, deep])).toEqual({ kind: "TooDeep", depth: 129 });
  });

  test("a client listed twice or without a block is refused", () => {
    // Not a Rust test. Yjs's apply keeps only the last block list of a client.
    const a = rootItem(STRING, "t", str("abc"));
    const b = rootItem(STRING, "t", str("de"));
    const contiguous = lists([5, 0, [a]], [5, 3, [b]]);
    // Yjs reads one run of structs, and its apply drops the first list and leaves the second waiting
    expect(yjsRead(contiguous)).not.toBeInstanceOf(Error);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, contiguous);
    expect(doc.getText("t").toString()).toBe("");
    expect(doc.store.pendingStructs).not.toBeNull();
    expect(admit(contiguous)).toEqual(malformed("a client listed twice"));
    const repeated = lists([5, 0, [a]], [6, 0, [b]], [5, 3, [b]]);
    for (const [bytes, what] of [
      [repeated, "a client listed twice"],
      [lists([5, 0, [a]], [5, 3, []]), "a client listed twice"],
      [lists([5, 0, []]), "a client listed without a block"],
    ] as const) {
      expect(admit(bytes)).toEqual(malformed(what));
    }
    expect(admit(lists([5, 0, [a]], [6, 0, [b]]))).toBeNull();
  });
});

describe("room depth wire: yrs's reader", () => {
  test("a bigint value is refused in docs rooms", () => {
    // Not a Rust test. yrs reads lib0's bigint tag as the same integer, so the docs model could not tell it apart.
    const big = [122, 0, 0, 0, 0, 0, 0, 0, 7];
    const inArray = update(9, 0, [rootItem(ANY, "a", [1, 117, 1, ...big])]);
    for (const bytes of [update(9, 0, [rootItem(ANY, "a", [1, ...big])]), inArray]) {
      expect(admit(bytes, Depths.withSpans())).toEqual({ kind: "Unsupported", what: "bigint values" });
      expect(admit(bytes)).toBeNull();
    }
  });

  test("an 11 byte var int or negated i64 min is unreadable", () => {
    // yrs is built with overflow checks: an 11th byte shifts past 63 bits, and -i64::MIN overflows (a panic there)
    const eleven = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00];
    expect(admit(update(9, 0, [rootItem(ANY, "a", [1, 125, ...eleven])]))).toEqual(malformed("unreadable update"));
    const min = [0xc0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02];
    expect(admit(update(9, 0, [rootItem(ANY, "a", [1, 125, ...min])]))).toEqual(malformed("unreadable update"));
  });

  test("strings are strict utf 8 and keep a bom", () => {
    expect(admit(update(9, 0, [rootItem(STRING, "t", [2, 0xc3, 0x28])]))).toEqual(malformed("unreadable update"));
    expect(admit(update(9, 0, [rootItem(STRING, "t", [3, 0xed, 0xa0, 0x80])]))).toEqual(malformed("unreadable update"));
    // U+FEFF counts one clock, so a string item after it starts at clock 2
    const bom = update(9, 0, [rootItem(STRING, "t", [4, 0xef, 0xbb, 0xbf, 0x61]), rootItem(STRING, "t", str("b"))]);
    const depths = new Depths();
    expect(depths.record(bom)).toBeNull();
    expect(depths.containerDepth(9, 2)).toBe(0);
    expect(depths.containerDepth(9, 3)).toBeNull();
  });

  test("json depth counts brackets outside strings", () => {
    expect(admit(embed(`[${JSON.stringify("[".repeat(200))}, {"a": "]"}]`))).toBeNull();
    expect(admit(embed(nested(127)))).toBeNull();
    expect(admit(embed(nested(128)))).toEqual({ kind: "TooDeep", depth: 128 });
    expect(admit(embed(`[${nested(64)}, {"b": ${nested(130)}}]`))).toEqual({ kind: "TooDeep", depth: 132 });
    expect(admit(embed("]]]]["))).toEqual(malformed("unreadable update"));
  });

  test("embedded json is accepted as serde json reads it into an any", () => {
    const accepted = [
      "null",
      " true ",
      "false",
      "0",
      "-0",
      "1.5e3",
      "-1E-2",
      "9223372036854775807",
      "-9223372036854775808",
      "18446744073709551616",
      "1e308",
      "1e-400",
      "0e999999999999",
      '"a\\u00e9\\ud83d\\ude00\\n"',
      '{"a":[1,{"b":null}],"a":2}',
      "[]",
      "{}",
      "[ 1 , 2 ]",
      "\t\r\n[1]\n",
    ];
    for (const text of accepted) expect({ text, ok: admit(embed(text)) }).toEqual({ text, ok: null });
    const refused = [
      "",
      " ",
      "nul",
      "nulll",
      "01",
      "1.",
      ".5",
      "+1",
      "1e",
      "1e+",
      "-",
      "9223372036854775808",
      "18446744073709551615",
      "1e309",
      "1e9999999999",
      '"\\ud800"',
      '"\\udc00"',
      '"\\ud800\\u0041"',
      '{"\\udc00":1}',
      '"\\x"',
      '"a\u0001"',
      '"open',
      "[1,]",
      "[1 2]",
      '{"a":1,}',
      '{"a" 1}',
      "{1:2}",
      "[1]x",
      "NaN",
      "Infinity",
      "\u000c1",
      "\ufeff1",
    ];
    const unreadable = malformed("unreadable update");
    for (const text of refused) expect({ text, ok: admit(embed(text)) }).toEqual({ text, ok: unreadable });
  });

  test("an embed refused by serde json is unreadable", () => {
    expect(admit(embed('{"a":1}'))).toBeNull();
    expect(admit(embed("[1,]"))).toEqual(malformed("unreadable update"));
    expect(admit(embed("1e400"))).toEqual(malformed("unreadable update"));
  });
});
