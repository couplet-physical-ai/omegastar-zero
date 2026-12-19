import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";

import {
  bodyBytes,
  bodyText,
  errorResponse,
  formBody,
  jsonBody,
  jsonValue,
  Multipart,
  multipart,
  MultipartError,
  type OmzEnv,
  onError,
  pathI64,
  pathParam,
  pathStruct,
  pathTuple,
  pathUuid,
  pathUuids,
  pathValue,
} from "./hono.ts";
import { Base64Error, decodeBase64UrlNoPad } from "./base64.ts";
import { ListQuery, decodeCursor } from "./page.ts";

// Expected texts come from a probe that ran axum 0.8.9's extractors (Cargo.lock versions) on the same inputs.

const U = "0190c0de-0000-7000-8000-000000000001";

function app(): Hono<OmzEnv> {
  const a = new Hono<OmzEnv>();
  a.onError(onError);
  a.get("/path/uuid/:id", (c) => c.text(pathUuid(c, "id")));
  a.get("/path/i64/:id", (c) => c.text(String(pathI64(c, "id"))));
  a.get("/path/u32/:id", (c) => c.text(String(pathValue(c, "id", "u32"))));
  a.get("/path/bool/:id", (c) => c.text(String(pathValue(c, "id", "bool"))));
  a.get("/path/f64/:id", (c) => c.text(String(pathValue(c, "id", "f64"))));
  a.get("/path/str/:name", (c) => c.text(pathParam(c, "name")));
  a.get("/path/uu/:a/:b", (c) => c.text(pathUuids(c, ["a", "b"]).join("|")));
  a.get("/path/ssu/:a/:b/:c", (c) => c.text(pathTuple(c, [["a", "string"], ["b", "string"], ["c", "uuid"]] as const).join("|")));
  a.get("/path/si/:a/:b", (c) => c.text(pathTuple(c, [["a", "string"], ["b", "i64"]] as const).join("|")));
  a.get("/path/struct/:id/:n", (c) => c.json(pathStruct(c, { id: "uuid", n: "i64" })));
  a.get("/path/two/:a/:b", (c) => c.text(pathTuple(c, [["a", "uuid"]] as const).join("|")));
  a.get("/path/strs/:a/:b", (c) => c.text(pathTuple(c, [["a", "string"], ["b", "string"]] as const).join("|")));
  a.post("/json/value", async (c) => {
    const body = await jsonBody(c, z.object({ content: z.unknown() }));
    return c.text(JSON.stringify(body));
  });
  a.post("/json/raw", async (c) => {
    await jsonBody(c, z.unknown());
    return c.text(JSON.stringify(jsonValue(c)));
  });
  a.post("/bytes", async (c) => c.text(String((await bodyBytes(c)).length)));
  a.post("/string", async (c) => c.text(await bodyText(c)));
  a.post("/multipart", async (c) => {
    const fields = await multipart(c);
    return c.text(fields.map((f) => `[${f.name} ${f.filename} ${f.contentType} ${f.data.length}]`).join(""));
  });
  a.post("/multipart/first", async (c) => {
    const form = Multipart.from(c);
    const field = await form.nextField();
    return c.text(field === null ? "none" : `${field.name}=${await field.text()}`);
  });
  a.post("/form", async (c) => {
    await formBody(c, z.object({ name: z.string() }));
    return c.text("ok");
  });
  a.get("/form", async (c) => {
    await formBody(c, z.object({ name: z.string() }));
    return c.text("ok");
  });
  return a;
}

async function call(path: string, init?: RequestInit): Promise<[number, string]> {
  const res = await app().request(`http://localhost${path}`, init);
  return [res.status, await res.text()];
}

describe("Path", () => {
  const cases: [string, number, string][] = [
    ["/path/uuid/x", 400, "Invalid URL: Cannot parse `id` with value `x`: UUID parsing failed: invalid character: found `x` at 0"],
    [`/path/uuid/${U}`, 200, U],
    [`/path/uuid/${U.toUpperCase()}`, 200, U],
    [`/path/uuid/urn:uuid:${U}`, 200, U],
    [`/path/uuid/URN:UUID:${U}`, 200, U],
    ["/path/uuid/%ff", 400, "Invalid URL: Invalid UTF-8 in `id`"],
    ["/path/uuid/%zz", 400, "Invalid URL: Cannot parse `id` with value `%zz`: UUID parsing failed: invalid character: found `%` at 0"],
    ["/path/uuid/a%20b", 400, "Invalid URL: Cannot parse `id` with value `a b`: UUID parsing failed: invalid character: found ` ` at 1"],
    ["/path/uuid/%25ff", 400, "Invalid URL: Cannot parse `id` with value `%ff`: UUID parsing failed: invalid character: found `%` at 0"],
    ["/path/i64/x", 400, "Invalid URL: Cannot parse `x` to a `i64`"],
    ["/path/i64/+5", 200, "5"],
    ["/path/i64/9223372036854775808", 400, "Invalid URL: Cannot parse `9223372036854775808` to a `i64`"],
    ["/path/u32/-1", 400, "Invalid URL: Cannot parse `-1` to a `u32`"],
    ["/path/bool/yes", 400, "Invalid URL: Cannot parse `yes` to a `bool`"],
    ["/path/f64/abc", 400, "Invalid URL: Cannot parse `abc` to a `f64`"],
    ["/path/f64/inf", 200, "Infinity"],
    ["/path/str/a%2Fb", 200, "a/b"],
    ["/path/str/%ff", 400, "Invalid URL: Invalid UTF-8 in `name`"],
    ["/path/str/%e2%82", 400, "Invalid URL: Invalid UTF-8 in `name`"],
    ["/path/str/a%zzb", 200, "a%zzb"],
    ["/path/str/%41%zz", 200, "A%zz"],
    ["/path/uu/x/y", 400, "Invalid URL: Cannot parse `a` with value `x`: UUID parsing failed: invalid character: found `x` at 0"],
    [`/path/uu/${U}/y`, 400, "Invalid URL: Cannot parse `b` with value `y`: UUID parsing failed: invalid character: found `y` at 0"],
    ["/path/uu/%ff/y", 400, "Invalid URL: Invalid UTF-8 in `a`"],
    ["/path/uu/x/%ff", 400, "Invalid URL: Invalid UTF-8 in `b`"],
    ["/path/ssu/a/b/c", 400, "Invalid URL: Cannot parse `c` with value `c`: UUID parsing failed: invalid length: found 1"],
    [`/path/ssu/a/b/${U}`, 200, `a|b|${U}`],
    ["/path/ssu/%ff/b/c", 400, "Invalid URL: Invalid UTF-8 in `a`"],
    ["/path/si/a/b", 400, "Invalid URL: Cannot parse value at index 1 with value `b` to a `i64`"],
    ["/path/si/a/5", 200, "a|5"],
    ["/path/struct/x/1", 400, "Invalid URL: Cannot parse `id` with value `x`: UUID parsing failed: invalid character: found `x` at 0"],
    [`/path/struct/${U}/x`, 400, "Invalid URL: Cannot parse `n` with value `x` to a `i64`"],
    [
      "/path/two/a/b",
      500,
      "Wrong number of path arguments for `Path`. Expected 1 but got 2. Note that multiple parameters must be extracted with a tuple `Path<(_, _)>` or a struct `Path<YourParams>`",
    ],
    ["/path/strs/%ff/%fe", 400, "Invalid URL: Invalid UTF-8 in `a`"],
    ["/path/strs/a/%fe", 400, "Invalid URL: Invalid UTF-8 in `b`"],
  ];
  for (const [path, status, text] of cases) {
    test(path, async () => {
      expect(await call(path)).toEqual([status, text]);
    });
  }
});

const JSON_TYPE = { "content-type": "application/json" };

describe("Json content type", () => {
  const types: [string | undefined, number][] = [
    [undefined, 415],
    ["text/plain", 415],
    ["application/json; charset=utf-8", 200],
    ["application/vnd.api+json", 200],
    ["Application/JSON", 200],
    ["application/json ; charset=utf-8", 415],
    ["application/jsonx", 415],
    ["application/json;", 200],
    ["application/", 415],
    ["application/+json", 415],
    ["application/json, text/plain", 415],
    ["application/json; charset", 415],
    ["application/json", 200],
  ];
  for (const [type, status] of types) {
    test(String(type), async () => {
      const headers: Record<string, string> = type === undefined ? {} : { "content-type": type };
      const [got, text] = await call("/json/value", { method: "POST", headers, body: '{"content":1}' });
      expect(got).toBe(status);
      if (status === 415) expect(text).toBe("Expected request with `Content-Type: application/json`");
    });
  }
});

describe("Json serde_json::Value fields", () => {
  test("keep serde's view", async () => {
    const body = '{"content":{"colwidth":50.0,"b":1,"a":2}}';
    expect(await call("/json/value", { method: "POST", headers: JSON_TYPE, body })).toEqual([
      200,
      '{"content":{"a":2,"b":1,"colwidth":50.0}}',
    ]);
  });
  test("jsonValue", async () => {
    expect(await call("/json/raw", { method: "POST", headers: JSON_TYPE, body: '{"z":1e-6,"a":[7.0]}' })).toEqual([
      200,
      '{"a":[7.0],"z":1e-6}',
    ]);
  });
});

describe("body limit", () => {
  const big = "x".repeat(2 * 1024 * 1024 + 1);
  test("Bytes over 2 MiB", async () => {
    expect(await call("/bytes", { method: "POST", body: big })).toEqual([413, "Failed to buffer the request body: length limit exceeded"]);
  });
  test("String over 2 MiB", async () => {
    expect(await call("/string", { method: "POST", body: big })).toEqual([413, "Failed to buffer the request body: length limit exceeded"]);
  });
  test("Bytes at 2 MiB", async () => {
    expect(await call("/bytes", { method: "POST", body: big.slice(1) })).toEqual([200, String(2 * 1024 * 1024)]);
  });
  test("String with invalid UTF-8", async () => {
    expect(await call("/string", { method: "POST", body: Uint8Array.from([0xff]) })).toEqual([
      400,
      "Request body didn't contain valid UTF-8: invalid utf-8 sequence of 1 bytes from index 0",
    ]);
  });
});

describe("Multipart", () => {
  const B = "XyZ";
  const MP = { "content-type": `multipart/form-data; boundary=${B}` };
  const part = (name: string, data: string, filename?: string, ct?: string) =>
    `--${B}\r\nContent-Disposition: form-data; name="${name}"${filename === undefined ? "" : `; filename="${filename}"`}\r\n${
      ct === undefined ? "" : `Content-Type: ${ct}\r\n`
    }\r\n${data}\r\n`;
  const ok = `${part("a", "1")}${part("f", "hello", "f.txt", "text/plain")}--${B}--\r\n`;
  const OK = "[a null null 1][f f.txt text/plain 5]";
  const BAD = "Invalid `boundary` for `multipart/form-data` request";
  const cases: [string, Record<string, string>, string, number, string][] = [
    ["ok", MP, ok, 200, OK],
    ["no content type", {}, ok, 400, BAD],
    ["no boundary", { "content-type": "multipart/form-data" }, ok, 400, BAD],
    ["mixed", { "content-type": `multipart/mixed; boundary=${B}` }, ok, 400, BAD],
    ["text", { "content-type": `text/plain; boundary=${B}` }, ok, 400, BAD],
    ["form-data-x", { "content-type": `multipart/form-data-x; boundary=${B}` }, ok, 400, BAD],
    ["xboundary", { "content-type": `multipart/form-data; xboundary=${B}` }, ok, 400, BAD],
    ["quoted", { "content-type": `multipart/form-data; boundary="${B}"` }, ok, 200, OK],
    ["empty boundary", { "content-type": "multipart/form-data; boundary=" }, ok, 400, "incomplete multipart stream"],
    ["case", { "content-type": `Multipart/Form-Data; Boundary=${B}` }, ok, 200, OK],
    ["empty body", MP, "", 400, "incomplete multipart stream"],
    ["garbage", MP, "garbage", 400, "incomplete multipart stream"],
    ["only boundary", MP, `--${B}\r\n`, 400, "incomplete multipart stream"],
    ["no closing", MP, part("a", "1"), 400, 'field "a" received with incomplete data'],
    ["no disposition", MP, `--${B}\r\nContent-Type: text/plain\r\n\r\nx\r\n--${B}--\r\n`, 200, "[ null text/plain 1]"],
    ["cut data", MP, `--${B}\r\nContent-Disposition: form-data; name="a"\r\n\r\nx`, 400, 'field "a" received with incomplete data'],
    ["bad header", MP, `--${B}\r\nContent-Disposition: form-data; name="a"\r\nbad header\r\n\r\nx\r\n--${B}--\r\n`, 400, "failed to read headers"],
    ["no fields", MP, `--${B}--\r\n`, 200, ""],
    ["over limit", MP, `${part("a", "x".repeat(2 * 1024 * 1024 + 10))}--${B}--\r\n`, 413, "Request payload is too large"],
    ["preamble", MP, `preamble\r\n${ok}`, 200, OK],
    ["nameless", MP, `--${B}\r\nContent-Disposition: form-data\r\n\r\nx\r\n--${B}--\r\n`, 200, "[ null null 1]"],
  ];
  for (const [name, headers, body, status, text] of cases) {
    test(name, async () => {
      expect(await call("/multipart", { method: "POST", headers, body })).toEqual([status, text]);
    });
  }
  test("streaming stops before the limit", async () => {
    const body = `${part("a", "1")}${part("b", "x".repeat(3 * 1024 * 1024))}--${B}--\r\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(body);
        for (let i = 0; i < bytes.length; i += 64 * 1024) controller.enqueue(bytes.subarray(i, i + 64 * 1024));
        controller.close();
      },
    });
    expect(await call("/multipart/first", { method: "POST", headers: MP, body: stream, duplex: "half" } as RequestInit)).toEqual([
      200,
      "a=1",
    ]);
  });
  test("MultipartError keeps multer's text", () => {
    const error = new MultipartError(413, "failed to read stream");
    expect(error.status()).toBe(413);
    expect(error.bodyText()).toBe("Request payload is too large");
    expect(error.multerText).toBe("failed to read stream");
  });
});

describe("Form", () => {
  test("415 without the form content type", async () => {
    expect(await call("/form", { method: "POST", body: "name=a" })).toEqual([
      415,
      "Form requests must have `Content-Type: application/x-www-form-urlencoded`",
    ]);
    expect(
      await call("/form", { method: "POST", headers: { "content-type": "Application/x-www-form-urlencoded" }, body: "name=a" }),
    ).toEqual([415, "Form requests must have `Content-Type: application/x-www-form-urlencoded`"]);
  });
  test("charset parameter accepted", async () => {
    expect(
      await call("/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: "name=a",
      }),
    ).toEqual([200, "ok"]);
  });
});

function thrownText(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "ok";
}

describe("ListQuery", () => {
  const cases: [string, string][] = [
    ["limit=abc", "Failed to deserialize query string: limit: invalid digit found in string"],
    ["limit=-1", "Failed to deserialize query string: limit: invalid digit found in string"],
    ["limit=", "Failed to deserialize query string: limit: cannot parse integer from empty string"],
    ["limit=1.5", "Failed to deserialize query string: limit: invalid digit found in string"],
    ["limit=4294967296", "Failed to deserialize query string: limit: number too large to fit in target type"],
    ["limit=1&limit=2", "Failed to deserialize query string: duplicate field `limit`"],
    ["cursor=a&cursor=b", "Failed to deserialize query string: duplicate field `cursor`"],
    ["limit=+1", "Failed to deserialize query string: limit: invalid digit found in string"],
    ["limit=%2B1", "ok"],
    ["limit=1&x=2", "ok"],
    ["limit=0x10", "Failed to deserialize query string: limit: invalid digit found in string"],
  ];
  for (const [query, expected] of cases) {
    test(query, () => {
      expect(thrownText(() => ListQuery.fromQuery(query))).toBe(expected);
    });
  }
});

describe("cursor base64", () => {
  const cases: [string, string][] = [
    ["*", "Invalid symbol 42, offset 0."],
    ["A", "Invalid input length: 1"],
    ["AB", "Invalid last symbol 66, offset 1."],
    ["AA", "[0]"],
    ["AAA", "[0,0]"],
    ["AAB", "Invalid last symbol 66, offset 2."],
    ["AAAA", "[0,0,0]"],
    ["AAAAA", "Invalid input length: 5"],
    ["AA==", "Invalid padding"],
    ["A=", "Invalid symbol 61, offset 1."],
    ["AAA=", "Invalid padding"],
    ["AB*D", "Invalid symbol 42, offset 2."],
    ["AAAA*", "Invalid symbol 42, offset 4."],
    ["AAAAAB", "Invalid last symbol 66, offset 5."],
    ["é", "Invalid symbol 195, offset 0."],
    ["AAAAAAA*", "Invalid symbol 42, offset 7."],
    ["+/", "Invalid symbol 43, offset 0."],
    ["AQ", "[1]"],
    ["AQI", "[1,2]"],
    ["AQID", "[1,2,3]"],
  ];
  for (const [input, expected] of cases) {
    test(input, () => {
      // The base64 crate's refusals stay refusals; the text is the runtime's.
      let out: string;
      try {
        out = JSON.stringify([...decodeBase64UrlNoPad(Buffer.from(input, "utf8"))]);
      } catch (error) {
        expect(error).toBeInstanceOf(Base64Error);
        out = "refused";
      }
      expect(out).toBe(expected.startsWith("[") ? expected : "refused");
    });
  }
  test("decodeCursor wraps the text", () => {
    expect(() => decodeCursor("*")).toThrow("invalid cursor: ");
  });
});

describe("mounted routers", () => {
  test("path params under app.route and the /api/ JSON shape", async () => {
    const sub = new Hono<OmzEnv>();
    sub.get("/items/:id", (c) => c.text(pathUuid(c, "id")));
    const root = new Hono<OmzEnv>();
    root.onError(onError);
    root.route("/api/v1/x", sub);
    const res = await root.request("http://localhost/api/v1/x/items/%ff");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Invalid URL: Invalid UTF-8 in `id`");
    const ok = await root.request(`http://localhost/api/v1/x/items/${U.toUpperCase()}`);
    expect(await ok.text()).toBe(U);
  });
});

describe("byte order marks", () => {
  test("a multipart field name keeps a leading BOM, as multer's str::from_utf8", async () => {
    const bomApp = new Hono<OmzEnv>();
    bomApp.post("/m", async (c) => {
      const fields = await multipart(c);
      return c.text(fields.map((f) => JSON.stringify(f.name)).join(","));
    });
    const body = Buffer.concat([
      Buffer.from('--b\r\nContent-Disposition: form-data; name="'),
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('file"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--b--\r\n'),
    ]);
    const response = await bomApp.request("/m", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=b" },
      body,
    });
    expect(await response.text()).toBe(JSON.stringify("\ufefffile"));
  });

  test("a String body keeps a leading BOM", async () => {
    const bomApp = new Hono<OmzEnv>();
    bomApp.post("/t", async (c) => c.text(String((await bodyText(c)).codePointAt(0))));
    const response = await bomApp.request("/t", { method: "POST", body: Buffer.from([0xef, 0xbb, 0xbf, 0x61]) });
    expect(await response.text()).toBe("65279");
  });
});


/// What `run` wrote on stderr.
function captured(run: () => void): string {
  const write = process.stderr.write.bind(process.stderr);
  let text = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stderr.write = write;
  }
  return text;
}

describe("errors of aborted requests", () => {
  test("a 500 is logged unless the request's own client aborted it (axum dropped the future)", () => {
    const failure = new Error("runtime logs killed");
    expect(captured(() => errorResponse(failure, "/api/v1/x"))).toContain("request failed");
    const client = new AbortController();
    client.abort();
    let response: Response | undefined;
    expect(captured(() => (response = errorResponse(failure, "/api/v1/x", client.signal)))).toBe("");
    expect(response?.status).toBe(500);
  });
});
