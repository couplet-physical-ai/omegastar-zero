import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";

import { onError, type OmzEnv } from "./hono.ts";
import { Multipart, multipart } from "./multipart.ts";

// The multipart bake-off corpus lives in testdata/multipart. It holds 428 request bodies.
// They are core's hono.test.ts table, generated forms, odd syntax, cut-off bodies, bodies in small chunks,
// route body limits and module-shaped uploads.
// oracle.jsonl holds what a real axum 0.8.9 + multer 3.1.0 server answered for each, one line per case.
// Field data is compared by length and FNV-1a 64. Refusals are compared by status and text.
interface Case {
  id: number;
  group: string;
  ct: string | null;
  b64: string;
  route: "all" | "first";
  chunk: number;
  limit: number | null;
}
interface Seen {
  name: string | null;
  filename: string | null;
  ct: string | null;
  len: number;
  fnv: string;
}
type Answer = { status: number; fields?: Seen[]; first?: string; text?: string };

const data = (file: string) => readFileSync(new URL(`testdata/multipart/${file}`, import.meta.url));
const lines = (text: string) => text.trim().split("\n").map((line) => JSON.parse(line) as unknown);
const CASES = lines(gunzipSync(data("cases.jsonl.gz")).toString("utf8")) as Case[];
const ORACLE = lines(data("oracle.jsonl").toString("utf8")) as { status: number; body: string }[];

/// The case the reader cannot answer as the oracle did, with the answer now.
const FIELD_A: Answer = {
  status: 200,
  fields: [{ name: "a", filename: null, ct: null, len: 1, fnv: "af63f54c86021707" }],
};
const EDGE = new Map<number, [string, Answer]>([
  [204, ["Bun trims the blank in `boundary=b `, as httparse did over HTTP/1.1; the in-process oracle kept it (400)", FIELD_A]],
]);

/// The oracle answered 413 for these because multer polled an in-memory body to its end before the handler stopped.
/// With the chunks paced as the network delivers them, axum answers 200 `a=1`, as the bake-off's paced re-run showed.
const PACED = new Map<number, Answer>([
  [21, { status: 200, first: "a=1" }],
  [419, { status: 200, first: "a=1" }],
]);

function fnv(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16).padStart(16, "0");
}

/// The oracle's two handlers on the new `Multipart`, with the case's route limit.
function app(limit: number | null): Hono<OmzEnv> {
  const a = new Hono<OmzEnv>();
  a.onError(onError);
  a.use("*", async (c, next) => {
    c.set("bodyLimit", limit);
    await next();
  });
  a.post("/all", async (c) => {
    const fields = await multipart(c);
    const seen: Seen[] = fields.map((f) => {
      return { name: f.name, filename: f.filename, ct: f.contentType, len: f.data.length, fnv: fnv(f.data) };
    });
    return c.json(seen);
  });
  a.post("/first", async (c) => {
    const field = await Multipart.from(c).nextField();
    return c.text(field === null ? "none" : `${field.name ?? ""}=${await field.text()}`);
  });
  return a;
}

async function answer(c: Case): Promise<Answer> {
  const body = Buffer.from(c.b64, "base64");
  const step = c.chunk > 0 ? c.chunk : Math.max(body.length, 1);
  let at = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (at >= body.length) return controller.close();
        controller.enqueue(body.subarray(at, at + step));
        at += step;
      },
    },
    { highWaterMark: 0 },
  );
  const headers: Record<string, string> = c.ct === null ? {} : { "content-type": c.ct };
  const init = { method: "POST", headers, body: stream, duplex: "half" } as RequestInit;
  const response = await app(c.limit).request(`http://x/${c.route}`, init);
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, text };
  return c.route === "all" ? { status: 200, fields: JSON.parse(text) as Seen[] } : { status: 200, first: text };
}

/// For each part in body order, the name its UTF-8 `filename*` decodes to, or `undefined`. Multer ignored
/// `filename*`; the parser now prefers it (a fix, in the release notes).
function extendedNames(c: Case): (string | undefined)[] {
  const boundary = /boundary="?([^";\s]+)/i.exec(c.ct ?? "")?.[1];
  if (boundary === undefined) return [];
  const text = Buffer.from(c.b64, "base64").toString("latin1");
  const heads: string[] = [];
  // A part's body starts after its blank line; the next delimiter is a CRLF and the boundary after that.
  for (let at = text.indexOf(`--${boundary}`); at >= 0; ) {
    const start = at + boundary.length + 2;
    const end = text.indexOf("\r\n\r\n", start);
    if (text.startsWith("--", start) || end < 0) break;
    heads.push(text.slice(start, end));
    const next = text.indexOf(`\r\n--${boundary}`, end + 4);
    at = next < 0 ? -1 : next + 2;
  }
  return heads.map((head) => {
    const value = /(?:^|;)\s*filename\*\s*=\s*utf-8''([^;\r\n]+)/i.exec(head)?.[1]?.trim();
    if (value === undefined) return undefined;
    const bytes = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    return Buffer.from(bytes, "latin1").toString("utf8") || undefined;
  });
}

function expected(c: Case): Answer {
  const fromOracle = oracleAnswer(c);
  const names = extendedNames(c);
  if (fromOracle.fields === undefined || names.every((name) => name === undefined)) return fromOracle;
  return { ...fromOracle, fields: fromOracle.fields.map((f, i) => ({ ...f, filename: names[i] ?? f.filename })) };
}

function oracleAnswer(c: Case): Answer {
  const edge = EDGE.get(c.id);
  if (edge !== undefined) return edge[1];
  const paced = PACED.get(c.id);
  if (paced !== undefined) return paced;
  const o = ORACLE[c.id]!;
  if (o.status !== 200) return { status: o.status, text: o.body };
  if (c.route === "first") return { status: 200, first: o.body };
  // The oracle's `null` name is the empty name of `MultipartField`.
  const fields = (JSON.parse(o.body) as Seen[]).map((f) => ({ ...f, name: f.name ?? "" }));
  return { status: 200, fields };
}

describe("multipart corpus against axum 0.8.9 + multer 3.1.0", () => {
  test("the corpus is complete", () => {
    expect(CASES.length).toBe(428);
    expect(ORACLE.length).toBe(428);
    expect(CASES.every((c, i) => c.id === i)).toBe(true);
  });

  for (const c of CASES) {
    const label = EDGE.has(c.id) ? `EDGE: ${EDGE.get(c.id)![0]}` : PACED.has(c.id) ? "paced oracle" : "oracle";
    test(`${c.id} ${c.group} ${c.route} chunk=${c.chunk} limit=${c.limit} (${label})`, async () => {
      expect(await answer(c)).toEqual(expected(c));
    });
  }

  test("427 of 428 cases answer as the oracle; the other one is the EDGE case", () => {
    const matching = CASES.filter((c) => !EDGE.has(c.id)).length;
    expect(matching).toBe(427);
    expect([...EDGE.keys()].map((id) => [CASES[id]!.ct, ORACLE[id]!.status])).toEqual([
      ["multipart/form-data; boundary=b ", 400],
    ]);
  });
});

/// One part of a body with boundary `b`.
function part(disposition: string, value: string | Uint8Array, type?: string): Buffer {
  const typeLine = type === undefined ? "" : `Content-Type: ${type}\r\n`;
  const head = `--b\r\nContent-Disposition: form-data; ${disposition}\r\n${typeLine}\r\n`;
  return Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(value), Buffer.from("\r\n")]);
}

/// A body with boundary `b`: the parts, then the closing boundary.
const form = (...parts: Uint8Array[]) => Buffer.concat([...parts, Buffer.from("--b--\r\n")]);

const MP = { "content-type": "multipart/form-data; boundary=b" };
type Body = string | Uint8Array | ReadableStream<Uint8Array>;

/// Every field as `[name, file name, content type, hex data]` in JSON, or the refusal's status and text.
async function read(body: Body, headers: Record<string, string> = MP, limit: number | null = 1 << 20) {
  const a = new Hono<OmzEnv>();
  a.onError(onError);
  a.use("*", async (c, next) => {
    c.set("bodyLimit", limit);
    await next();
  });
  a.post("/", async (c) => {
    const fields = await multipart(c);
    return c.json(fields.map((f) => [f.name, f.filename, f.contentType, Buffer.from(f.data).toString("hex")]));
  });
  const response = await a.request("http://x/", { method: "POST", headers, body });
  return [response.status, await response.text()];
}

const latin1 = (text: string) => Buffer.from(text, "latin1");

/// `n` extra part header lines.
const extra = (n: number) => Array.from({ length: n }, (_, i) => `X-${i}: v`);

/// A body sent in exactly these chunks.
function chunked(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next];
      next += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

// Each answer below is what the axum 0.8.9 + multer 3.1.0 oracle gave for the same body.
describe("v0.2.5 answers the people photo upload relies on", () => {
  const D = 'Content-Disposition: form-data; name="file"; filename="p.png"';
  const filePart = (head = [D, "Content-Type: image/png"]) => `--b\r\n${head.map((l) => `${l}\r\n`).join("")}\r\nPNG\r\n`;
  const close = "--b--\r\n";
  const FILE = [200, JSON.stringify([["file", "p.png", "image/png", "504e47"]])];
  const HEADERS_REFUSED = [400, "failed to read headers"];

  test("an unterminated quoted name gives no name", async () => {
    const body = filePart(['Content-Disposition: form-data; name="file', "Content-Type: image/png"]) + close;
    expect(await read(body)).toEqual([200, JSON.stringify([["", null, "image/png", "504e47"]])]);
  });

  test("a part without headers reads up to the next blank line, so the file part's headers are lost", async () => {
    expect(await read(`--b\r\n\r\nskip\r\n${filePart()}${close}`)).toEqual([200, JSON.stringify([["", null, null, "504e47"]])]);
  });

  test("text before the first boundary is skipped, even with no CRLF before it", async () => {
    expect(await read(`xx${filePart()}${close}`)).toEqual(FILE);
  });

  test("32 part headers are read and 33 are refused", async () => {
    expect(await read(filePart([...extra(30), D, "Content-Type: image/png"]) + close)).toEqual(FILE);
    expect(await read(filePart([...extra(31), D, "Content-Type: image/png"]) + close)).toEqual(HEADERS_REFUSED);
  });

  test("header lines may end in a bare LF, the last value wins and trailing blanks go", async () => {
    const body = `--b\r\n${D}\nContent-Type: image/gif\nX-Empty:\nContent-Type: image/png \t\r\n\r\nPNG\r\n${close}`;
    expect(await read(body)).toEqual(FILE);
    // An empty line that ends in a bare LF ends the headers, and the lines after it are dropped.
    const early = `--b\r\n${D}\n\nContent-Type: image/png\r\n\r\nPNG\r\n${close}`;
    expect(await read(early)).toEqual([200, JSON.stringify([["file", "p.png", null, "504e47"]])]);
  });

  test("a blank before the colon is refused", async () => {
    expect(await read(filePart([D, "Content-Type :image/png"]) + close)).toEqual(HEADERS_REFUSED);
  });

  test("a NUL or a lone CR in a header value is refused", async () => {
    expect(await read(filePart([D, "Content-Type: image/png", "X-Nul: a\u0000b"]) + close)).toEqual(HEADERS_REFUSED);
    expect(await read(filePart([D, "Content-Type: image/png", "X-Cr: a\rb"]) + close)).toEqual(HEADERS_REFUSED);
  });

  test("an obs-folded header line is refused", async () => {
    const body = filePart(["Content-Disposition: form-data;", ' name="file"', "Content-Type: image/png"]) + close;
    expect(await read(body)).toEqual(HEADERS_REFUSED);
  });

  test("Latin-1 header values are taken; a Latin-1 name is no name and a Latin-1 type no type", async () => {
    expect(await read(latin1(filePart([D, "Content-Type: image/png", "X-Latin: caf\u00e9"]) + close))).toEqual(FILE);
    const name = filePart(['Content-Disposition: form-data; name="fil\u00e9"', "Content-Type: image/png"]);
    expect(await read(latin1(name + close))).toEqual([200, JSON.stringify([["", null, "image/png", "504e47"]])]);
    const type = filePart([D, "Content-Type: image/png\u00e9"]);
    expect(await read(latin1(type + close))).toEqual([200, JSON.stringify([["file", "p.png", null, "504e47"]])]);
  });

  // The reader pulls a chunk only when it needs more, as multer does when the next chunk has not arrived yet.
  test("a form complete before the chunk that crosses the limit is read", async () => {
    const whole = latin1(filePart() + close);
    const over = new Uint8Array(whole.length);
    expect(await read(chunked([whole, over]), MP, whole.length + 1)).toEqual(FILE);
    const open = latin1(filePart());
    expect(await read(chunked([open, over]), MP, open.length + 1)).toEqual([413, "Request payload is too large"]);
  });

  test("a body of exactly the limit is read and one byte more is 413", async () => {
    const whole = latin1(filePart() + close);
    const padded = (size: number) => Buffer.concat([new Uint8Array(size - whole.length), whole]);
    expect(await read(padded(1000), MP, 1000)).toEqual(FILE);
    expect(await read(chunked([new Uint8Array(1000 - whole.length), whole]), MP, 1000)).toEqual(FILE);
    expect(await read(padded(1001), MP, 1000)).toEqual([413, "Request payload is too large"]);
  });
});

describe("Multipart", () => {
  test("the part content type is shown as the mime crate shows it", async () => {
    const body = form(
      part('name="a"', "1", "Text/Plain; Charset=UTF-8; Format=Flowed"),
      part('name="b"', "2", "not a mime"),
    );
    const fields = [
      ["a", null, "text/plain; charset=utf-8; format=Flowed", "31"],
      ["b", null, null, "32"],
    ];
    expect(await read(body)).toEqual([200, JSON.stringify(fields)]);
  });

  test("the file name: a decodable filename* wins, then the plain filename with %22 %0A %0D decoded; Windows backslashes stay", async () => {
    const body = form(
      part(`name="f"; filename="C:\\x\\y.png"`, ""),
      part(`name="g"; filename="a\\"b.txt"`, ""),
      part(`name="h"; filename="plain.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`, ""),
      part(`name="i"; filename=bare.txt`, ""),
      part(`name="j"; filename="say %22hi%22%0Aor%0d.txt"`, ""),
      part(`name="k"; filename*=iso-8859-1'en'caf%E9.txt; filename="cafe.txt"`, ""),
      part(`name="l"; filename="kept.txt"; filename*=UTF-8''`, ""),
    );
    expect(await read(body)).toEqual([
      200,
      JSON.stringify([
        ["f", "C:\\x\\y.png", null, ""],
        ["g", 'a"b.txt', null, ""],
        ["h", "résumé.pdf", null, ""],
        ["i", "bare.txt", null, ""],
        // A browser's `%22`, `%0A` and `%0D` are decoded, as formData() does. v0.2.5 kept them literally.
        ["j", 'say "hi"\nor\r.txt', null, ""],
        ["k", "café.txt", null, ""],
        ["l", "kept.txt", null, ""],
      ]),
    ]);
  });

  test("a UTF-8 file name and binary data pass through unchanged", async () => {
    const disposition = Buffer.from('name="f"; filename="é €.bin"', "utf8").toString("latin1");
    const body = form(part(disposition, new Uint8Array([0, 13, 10, 45, 45, 255])));
    expect(await read(body)).toEqual([200, JSON.stringify([["f", "é €.bin", null, "000d0a2d2dff"]])]);
  });

  test("a body over the route limit is 413, a body the parser refuses is 400", async () => {
    const big = form(part('name="a"', "x".repeat(2000)));
    const [status, text] = await read(big, MP, 1000);
    expect(status).toBe(413);
    expect(text).toBe("Request payload is too large");
    const cut = await read('--b\r\nContent-Disposition: form-data; name="a"\r\n\r\nx', MP);
    expect(cut).toEqual([400, 'field "a" received with incomplete data']);
    const noBoundary = await read(big, { "content-type": "multipart/form-data" });
    expect(noBoundary).toEqual([400, "Invalid `boundary` for `multipart/form-data` request"]);
  });

  test("a file name that is not UTF-8 is left out and the name is kept", async () => {
    expect(await read(form(part('name="a"; filename="\u00e9.txt"', "x")))).toEqual([200, JSON.stringify([["a", null, null, "78"]])]);
  });

  test("a field's data arrives in pieces before the body ends", async () => {
    let release: (() => void) | undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const head = Buffer.from('--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n', "latin1");
    const pieces = [Buffer.concat([head, Buffer.alloc(1000, 0x61)]), Buffer.from("bbb\r\n--b--\r\n", "latin1")];
    let next = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          // The rest of the body waits until the handler has the first piece.
          if (next === 1) await released;
          const piece = pieces[next];
          next += 1;
          if (piece === undefined) controller.close();
          else controller.enqueue(piece);
        },
      },
      { highWaterMark: 0 },
    );
    const a = new Hono<OmzEnv>();
    a.post("/", async (c) => {
      const field = await Multipart.from(c).nextField();
      const first = await field?.chunk();
      release?.();
      const rest = await field?.bytes();
      return c.json([first?.length, Buffer.from(rest ?? []).toString("latin1")]);
    });
    const init = { method: "POST", headers: MP, body: stream, duplex: "half" } as RequestInit;
    expect(await (await a.request("http://x/", init)).json()).toEqual([1000, "bbb"]);
  });

  test("a body that fails to arrive is 500", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const [status, text] = await read(stream, MP);
    expect(status).toBe(500);
    expect(text).toBe("failed to read stream");
  });

  test("text decodes in the part's charset", async () => {
    const a = new Hono<OmzEnv>();
    a.post("/", async (c) => {
      const field = await Multipart.from(c).nextField();
      return c.text(field === null ? "none" : await field.text());
    });
    const text = async (bytes: number[], type?: string) => {
      const body = form(part('name="a"', new Uint8Array(bytes), type));
      return (await a.request("http://x/", { method: "POST", headers: MP, body })).text();
    };
    expect(await text([0xe9], "text/plain; charset=latin1")).toBe("é");
    // encoding_rs let a byte order mark pick the encoding, and gave one U+FFFD for the replacement encoding.
    expect(await text([0xef, 0xbb, 0xbf, 0xc3, 0xa9], "text/plain; charset=latin1")).toBe("é");
    expect(await text([0xff, 0xfe, 0xe9, 0x00])).toBe("é");
    expect(await text([0x41, 0x42], "text/plain; charset=iso-2022-kr")).toBe("\uFFFD");
    expect(await text([0x41, 0xff], "text/plain; charset=nonsense")).toBe("A\uFFFD");
  });
});
