import { describe, expect, test } from "bun:test";

import {
  Decoder,
  encode,
  type Field,
  FieldTrimmer,
  goawayFrame,
  huffmanDecode,
  MAX_STREAM_ID,
  ServerFrames,
} from "./h2fields.ts";

const text = new TextEncoder();
const PREFACE = text.encode("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");

function hex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value.replaceAll(" ", ""), "hex"));
}

/// Fields as text pairs, with a `!` before the name of a never-indexed one.
function shown(fields: Field[]): string[][] {
  const decoder = new TextDecoder();
  return fields.map((f) => [`${f.never ? "!" : ""}${decoder.decode(f.name)}`, decoder.decode(f.value)]);
}

function field(name: string, value: string, never = false): Field {
  return { name: text.encode(name), value: text.encode(value), never };
}

/// A frame of `type` with `flags` on `stream`.
function frame(type: number, flags: number, stream: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(9 + payload.length);
  out.set([payload.length >> 16, (payload.length >> 8) & 0xff, payload.length & 0xff, type, flags], 0);
  new DataView(out.buffer).setUint32(5, stream);
  out.set(payload, 9);
  return out;
}

function joined(parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(parts));
}

/// Splits a byte stream into frames: type, flags, stream and payload.
function frames(bytes: Uint8Array): { type: number; flags: number; stream: number; payload: Uint8Array }[] {
  const out = [];
  let at = 0;
  while (at < bytes.length) {
    const length = ((bytes[at] as number) << 16) | ((bytes[at + 1] as number) << 8) | (bytes[at + 2] as number);
    out.push({
      type: bytes[at + 3] as number,
      flags: bytes[at + 4] as number,
      stream: new DataView(bytes.buffer, bytes.byteOffset).getUint32(at + 5) & 0x7fffffff,
      payload: bytes.subarray(at + 9, at + 9 + length),
    });
    at += 9 + length;
  }
  return out;
}

describe("the HPACK decoder", () => {
  test("RFC 7541 C.3: requests without Huffman coding share the dynamic table", () => {
    const decoder = new Decoder();
    expect(shown(decoder.decode(hex("8286 8441 0f77 7777 2e65 7861 6d70 6c65 2e63 6f6d")))).toEqual([
      [":method", "GET"],
      [":scheme", "http"],
      [":path", "/"],
      [":authority", "www.example.com"],
    ]);
    expect(shown(decoder.decode(hex("8286 84be 5808 6e6f 2d63 6163 6865")))).toEqual([
      [":method", "GET"],
      [":scheme", "http"],
      [":path", "/"],
      [":authority", "www.example.com"],
      ["cache-control", "no-cache"],
    ]);
    expect(
      shown(decoder.decode(hex("8287 85bf 400a 6375 7374 6f6d 2d6b 6579 0c63 7573 746f 6d2d 7661 6c75 65"))),
    ).toEqual([
      [":method", "GET"],
      [":scheme", "https"],
      [":path", "/index.html"],
      [":authority", "www.example.com"],
      ["custom-key", "custom-value"],
    ]);
  });

  test("RFC 7541 C.4: the same requests Huffman coded", () => {
    const decoder = new Decoder();
    expect(shown(decoder.decode(hex("8286 8441 8cf1 e3c2 e5f2 3a6b a0ab 90f4 ff")))[3]).toEqual([
      ":authority",
      "www.example.com",
    ]);
    expect(shown(decoder.decode(hex("8286 84be 5886 a8eb 1064 9cbf")))[4]).toEqual(["cache-control", "no-cache"]);
    expect(shown(decoder.decode(hex("8287 85bf 4088 25a8 49e9 5ba9 7d7f 8925 a849 e95b b8e8 b4bf")))).toEqual([
      [":method", "GET"],
      [":scheme", "https"],
      [":path", "/index.html"],
      [":authority", "www.example.com"],
      ["custom-key", "custom-value"],
    ]);
  });

  test("RFC 7541 C.6: answers with eviction from a 256-byte table", () => {
    const decoder = new Decoder();
    decoder.decode(hex("3fe1 01"));
    const first = hex(
      "4882 6402 5885 aec3 771a 4b61 96d0 7abe 9410 54d4 44a8 2005 9504 0b81 66e0 82a6 2d1b ff6e 919d 29ad 1718 63c7 8f0b 97c8 e9ae 82ae 43d3",
    );
    expect(shown(decoder.decode(first))).toEqual([
      [":status", "302"],
      ["cache-control", "private"],
      ["date", "Mon, 21 Oct 2013 20:13:21 GMT"],
      ["location", "https://www.example.com"],
    ]);
    expect(shown(decoder.decode(hex("4883 640e ffc1 c0bf")))).toEqual([
      [":status", "307"],
      ["cache-control", "private"],
      ["date", "Mon, 21 Oct 2013 20:13:21 GMT"],
      ["location", "https://www.example.com"],
    ]);
    const third = hex(
      "88c1 6196 d07a be94 1054 d444 a820 0595 040b 8166 e084 a62d 1bff c05a 839b d9ab 77ad 94e7 821d d7f2 e6c7 b335 dfdf cd5b 3960 d5af 2708 7f36 72c1 ab27 0fb5 291f 9587 3160 65c0 03ed 4ee5 b106 3d50 07",
    );
    expect(shown(decoder.decode(third))).toEqual([
      [":status", "200"],
      ["cache-control", "private"],
      ["date", "Mon, 21 Oct 2013 20:13:22 GMT"],
      ["location", "https://www.example.com"],
      ["content-encoding", "gzip"],
      ["set-cookie", "foo=ASDJKHQKBZXOQWEOPIUAXQWEOIU; max-age=3600; version=1"],
    ]);
  });

  test("a never-indexed literal keeps its mark (RFC 7541 C.2.3)", () => {
    expect(shown(new Decoder().decode(hex("1008 7061 7373 776f 7264 0673 6563 7265 74")))).toEqual([["!password", "secret"]]);
  });

  test("decoding errors throw", () => {
    // Index 0, an index past the empty table, a size update after a field, a size update past 4096.
    // Then a string past the block, Huffman padding of 8 bits, padding of zeros, EOS, and an endless integer.
    for (const bad of ["80", "be", "8220", "3fe2 1f", "0003 6162", "0081 ff", "0081 18", "0084 ffff ffff", "ffff ffff ff"]) {
      expect(() => new Decoder().decode(hex(bad))).toThrow();
    }
  });

  test("Huffman strings decode every printable byte", () => {
    expect(new TextDecoder().decode(huffmanDecode(hex("f1e3 c2e5 f23a 6ba0 ab90 f4ff")))).toBe("www.example.com");
    expect(new TextDecoder().decode(huffmanDecode(hex("a8eb 1064 9cbf")))).toBe("no-cache");
  });
});

describe("the field trimmer", () => {
  const request = [field(":method", "GET"), field(":scheme", "https"), field(":path", "/me"), field(":authority", "a.test")];

  test("a connection without padded values passes byte for byte, in any pieces", () => {
    const settings = frame(0x4, 0, 0, new Uint8Array(0));
    const headers = frame(0x1, 0x5, 1, hex("8287 8441 8cf1 e3c2 e5f2 3a6b a0ab 90f4 ff"));
    const data = frame(0x0, 0x1, 3, text.encode("x".repeat(40_000)));
    const wire = joined([PREFACE, settings, headers, frame(0x1, 0x4, 3, hex("8387 84be")), data]);
    for (const size of [1, 7, 9, 100, wire.length]) {
      const trimmer = new FieldTrimmer();
      const out: Uint8Array[] = [];
      for (let at = 0; at < wire.length; at += size) out.push(...trimmer.push(wire.subarray(at, at + size)));
      expect(joined(out)).toEqual(wire);
    }
    // Whole frames that pass come out as one piece, for one write.
    expect(new FieldTrimmer().push(wire)).toEqual([wire]);
  });

  test("a padded value is trimmed; later blocks come as literals with the table's values", () => {
    const trimmer = new FieldTrimmer();
    // Padded, with a priority and END_STREAM; `authorization: Bearer ` goes into the dynamic table.
    const padded = joined([
      Uint8Array.of(3),
      hex("8000 0000 0f"),
      encode([...request, field("x-tab", "\tv\t"), field("x-lead", "  w")]),
      hex("5707 4265 6172 6572 20"),
      Uint8Array.of(0, 0, 0),
    ]);
    const out = joined(trimmer.push(joined([PREFACE, frame(0x1, 0x2d, 1, padded), frame(0x1, 0x5, 3, hex("8287 84be"))])));
    expect(out.subarray(0, PREFACE.length)).toEqual(PREFACE);
    const [first, second] = frames(out.subarray(PREFACE.length));
    expect([first?.type, first?.flags, first?.stream]).toEqual([0x1, 0x25, 1]);
    expect(first?.payload.subarray(0, 5)).toEqual(hex("8000 0000 0f"));
    const decoder = new Decoder();
    expect(shown(decoder.decode((first as { payload: Uint8Array }).payload.subarray(5)))).toEqual([
      [":method", "GET"],
      [":scheme", "https"],
      [":path", "/me"],
      [":authority", "a.test"],
      ["x-tab", "v"],
      ["x-lead", "w"],
      ["authorization", "Bearer"],
    ]);
    expect([second?.type, second?.flags, second?.stream]).toEqual([0x1, 0x5, 3]);
    expect(shown(decoder.decode((second as { payload: Uint8Array }).payload))).toEqual([
      [":method", "GET"],
      [":scheme", "https"],
      [":path", "/"],
      ["authorization", "Bearer"],
    ]);
  });

  test("a rewritten block longer than one frame goes on in CONTINUATION frames", () => {
    const trimmer = new FieldTrimmer();
    const big = [...request, field("x-big", `${"b".repeat(40_000)} `), field("cookie", "c", true)];
    const block = encode(big);
    const wire = joined([PREFACE, frame(0x1, 0x0, 5, block.subarray(0, 16_000)), frame(0x9, 0x0, 5, block.subarray(16_000, 32_000)), frame(0x9, 0x4, 5, block.subarray(32_000))]);
    const got = frames(joined(trimmer.push(wire)).subarray(PREFACE.length));
    expect(got.map((f) => [f.type, f.flags, f.stream])).toEqual([
      [0x1, 0x0, 5],
      [0x9, 0x0, 5],
      [0x9, 0x4, 5],
    ]);
    expect(got.every((f) => f.payload.length <= 16_384)).toBe(true);
    const fields = shown(new Decoder().decode(joined(got.map((f) => f.payload))));
    expect(fields.at(-2)).toEqual(["x-big", "b".repeat(40_000)]);
    expect(fields.at(-1)).toEqual(["!cookie", "c"]);
  });

  test("bytes it cannot follow pass unchanged and the rest goes unread", () => {
    const notH2 = text.encode("GET / HTTP/1.1\r\nHost: a\r\n\r\nmore bytes here");
    expect(joined(new FieldTrimmer().push(notH2))).toEqual(notH2);
    // A bad HPACK block stops the reading, so a padded value after it passes as it came.
    const bad = frame(0x1, 0x5, 1, hex("80"));
    const later = frame(0x1, 0x5, 3, encode([...request, field("x", " y")]));
    const wire = joined([PREFACE, bad, later]);
    expect(joined(new FieldTrimmer().push(wire))).toEqual(wire);
    // A CONTINUATION for another stream.
    const split = joined([PREFACE, frame(0x1, 0x0, 1, hex("82")), frame(0x9, 0x4, 3, hex("87")), later]);
    expect(joined(new FieldTrimmer().push(split))).toEqual(split);
  });
});

describe("the server's frames", () => {
  // The server's SETTINGS, a HEADERS, a DATA of 40 000 bytes (longer than any chunk below) and an empty SETTINGS ack.
  const settings = frame(0x4, 0x0, 0, hex("000300000064"));
  const headers = frame(0x1, 0x4, 1, hex("88"));
  const data = frame(0x0, 0x1, 1, new Uint8Array(40_000).fill(7));
  const ack = frame(0x4, 0x1, 0, new Uint8Array(0));
  const wire = joined([settings, headers, data, ack]);
  const goaway = goawayFrame(MAX_STREAM_ID);

  test("a GOAWAY names the stream with NO_ERROR on stream 0", () => {
    expect(frames(goaway)).toEqual([{ type: 0x7, flags: 0, stream: 0, payload: hex("7fffffff 00000000") }]);
    expect(frames(goawayFrame(5))[0]?.payload).toEqual(hex("00000005 00000000"));
  });

  test("pass byte for byte in any pieces, and a frame of the listener's own goes in between two of the server's", () => {
    for (const size of [1, 2, 9, 10, 1000, 65_536]) {
      // Inserted before any byte has come, after a few pieces, and in the middle of the DATA frame.
      const count = Math.ceil(wire.length / size);
      const middle = Math.floor((settings.length + headers.length + 20_000) / size);
      for (const after of [0, 1, 3, middle].map((piece) => Math.min(piece, count - 1))) {
        const out = new ServerFrames();
        const sent: Uint8Array[] = [];
        let pieces = 0;
        for (let at = 0; at < wire.length; at += size) {
          if (pieces === after) sent.push(...out.insert(goaway));
          sent.push(...out.push(wire.subarray(at, at + size)));
          pieces += 1;
        }
        const got = frames(joined(sent));
        // The server's frames all came, in order, with the GOAWAY once between two of them and never first.
        expect(got.filter((f) => f.type !== 0x7)).toEqual(frames(wire));
        const at = got.findIndex((f) => f.type === 0x7);
        expect(at).toBeGreaterThan(0);
        expect(got.filter((f) => f.type === 0x7)).toHaveLength(1);
      }
    }
  });

  test("a frame of the listener's own never goes inside a header block that goes on in CONTINUATION frames", () => {
    const block = [
      frame(0x1, 0x0, 1, new Uint8Array(30).fill(0x88)),
      frame(0x9, 0x0, 1, new Uint8Array(30).fill(0x88)),
      frame(0x9, 0x4, 1, new Uint8Array(30).fill(0x88)),
    ];
    const push = [frame(0x5, 0x0, 1, new Uint8Array(30).fill(0x88)), frame(0x9, 0x4, 1, new Uint8Array(30).fill(0x88))];
    // A short DATA frame: every insertion point is tried, so the stream stays small.
    const end = frame(0x0, 0x1, 1, new Uint8Array(30).fill(7));
    const split = joined([settings, ...block, ...push, end]);
    for (const size of [1, 9, 10, 39, 40, 41]) {
      for (let after = 0; after * size < split.length; after += 1) {
        const out = new ServerFrames();
        const sent: Uint8Array[] = [];
        let pieces = 0;
        for (let at = 0; at < split.length; at += size) {
          if (pieces === after) sent.push(...out.insert(goaway));
          sent.push(...out.push(split.subarray(at, at + size)));
          pieces += 1;
        }
        const types = frames(joined(sent)).map((f) => f.type);
        const at = types.indexOf(0x7);
        expect(types.filter((type) => type !== 0x7)).toEqual(frames(split).map((f) => f.type));
        // Right after the GOAWAY comes a frame that starts something: never a CONTINUATION.
        expect(types[at + 1]).not.toBe(0x9);
        expect(at).toBeGreaterThan(0);
      }
    }
  });

  test("nothing comes before the server's first frame; at a boundary the frame goes at once", () => {
    const out = new ServerFrames();
    expect(out.insert(goaway)).toEqual([]);
    expect(joined(out.push(settings))).toEqual(joined([settings, goaway]));
    expect(out.insert(goaway)).toEqual([goaway]);
    expect(out.push(headers.subarray(0, 4))).toEqual([headers.subarray(0, 4)]);
    expect(out.insert(goaway)).toEqual([]);
    expect(joined(out.push(headers.subarray(4)))).toEqual(joined([headers.subarray(4), goaway]));
  });
});
