import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

import { Hono } from "hono";

import { type OmzEnv, onError, pathParam } from "../core/hono.ts";
import { percentDecode, webApp } from "./web.ts";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/// A web directory with `index.html`, `app.js`, `assets/` (no index), `docs/index.html`, and a secret beside it.
function site(): { dir: string; app: Hono } {
  const root = mkdtempSync(join(tmpdir(), "omz-web-"));
  scratch.push(root);
  const dir = join(root, "web");
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "index.html"), "<html>shell</html>");
  writeFileSync(join(dir, "app.js"), "boot()");
  writeFileSync(join(dir, "assets", "logo.SVG"), "<svg/>");
  writeFileSync(join(dir, "assets", "data.unknownext"), "x");
  writeFileSync(join(dir, "assets", ".hidden"), "h");
  writeFileSync(join(dir, "docs", "index.html"), "<html>docs</html>");
  writeFileSync(join(dir, "ten.txt"), "0123456789");
  writeFileSync(join(root, "secret"), "do not serve");
  const when = new Date("2026-12-01T10:00:00.750Z");
  utimesSync(join(dir, "app.js"), when, when);
  return { dir, app: new Hono().all("*", webApp(dir)) };
}

async function get(app: Hono, uri: string, init: RequestInit = {}) {
  const response = await app.request(uri, init);
  return { status: response.status, headers: response.headers, body: await response.text() };
}

describe("web app", () => {
  test("serves files with their type, size, date and ranges", async () => {
    const { app } = site();
    const script = await get(app, "/app.js");
    expect(script.status).toBe(200);
    expect(script.body).toBe("boot()");
    expect(script.headers.get("content-type")).toBe("text/javascript");
    expect(script.headers.get("accept-ranges")).toBe("bytes");
    expect(script.headers.get("content-length")).toBe("6");
    expect(script.headers.get("last-modified")).toBe("Tue, 01 Dec 2026 10:00:00 GMT");
    expect((await get(app, "/assets/logo.SVG")).headers.get("content-type")).toBe("image/svg+xml");
    expect((await get(app, "/assets/data.unknownext")).headers.get("content-type")).toBe("application/octet-stream");
    expect((await get(app, "/assets/.hidden")).headers.get("content-type")).toBe("application/octet-stream");
    expect((await get(app, "/ten.txt")).headers.get("content-type")).toBe("text/plain");
  });

  test("other paths answer index.html", async () => {
    const { app } = site();
    for (const uri of ["/", "/people/42", "/install", "/nope.js", "/app.js/more"]) {
      const page = await get(app, uri);
      expect([uri, page.status, page.body]).toEqual([uri, 200, "<html>shell</html>"]);
      expect(page.headers.get("content-type")).toBe("text/html");
    }
    // A file path with a trailing slash still names the file.
    expect((await get(app, "/app.js/")).body).toBe("boot()");
  });

  test("directories redirect to their slash and serve their index.html", async () => {
    const { app } = site();
    const moved = await get(app, "/docs");
    expect([moved.status, moved.headers.get("location"), moved.body]).toEqual([307, "/docs/", ""]);
    expect((await get(app, "/docs?tab=1")).headers.get("location")).toBe("/docs/?tab=1");
    expect((await get(app, "/docs/")).body).toBe("<html>docs</html>");
    // A directory without index.html falls back to the app's.
    expect((await get(app, "/assets/")).body).toBe("<html>shell</html>");
  });

  test("paths that leave the directory get index.html", async () => {
    const { app } = site();
    for (const uri of ["/%2e%2e%2fsecret", "/..%2Fsecret", "/%2Fetc%2Fpasswd", "/%ff", "/a%00b"]) {
      const page = await get(app, uri);
      expect([uri, page.status, page.body]).toEqual([uri, 200, "<html>shell</html>"]);
    }
    // v0.2.5 answered 500 to a HEAD with a NUL byte in the path; now it takes the fallback like GET.
    const nul = await get(app, "/a%00b", { method: "HEAD" });
    expect([nul.status, nul.headers.get("content-type")]).toEqual([200, "text/html"]);
  });

  test("only GET and HEAD", async () => {
    const { app } = site();
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const answer = await get(app, "/app.js", { method });
      expect([answer.status, answer.headers.get("allow"), answer.body]).toEqual([405, "GET,HEAD", ""]);
    }
    const head = await get(app, "/app.js", { method: "HEAD" });
    expect([head.status, head.body, head.headers.get("content-length")]).toEqual([200, "", "6"]);
    const missing = await get(app, "/people", { method: "HEAD" });
    expect([missing.status, missing.headers.get("content-type")]).toEqual([200, "text/html"]);
  });

  test("conditional requests", async () => {
    const { app } = site();
    const same = await get(app, "/app.js", { headers: { "if-modified-since": "Tue, 01 Dec 2026 10:00:00 GMT" } });
    expect([same.status, same.body, same.headers.get("last-modified")]).toEqual([304, "", null]);
    const later = await get(app, "/app.js", { headers: { "if-modified-since": "Wed, 02 Dec 2026 10:00:00 GMT" } });
    expect(later.status).toBe(304);
    const older = await get(app, "/app.js", { headers: { "if-modified-since": "Tue, 01 Dec 2026 09:59:59 GMT" } });
    expect(older.status).toBe(200);
    const garbage = await get(app, "/app.js", { headers: { "if-modified-since": "yesterday" } });
    expect(garbage.status).toBe(200);
    const changed = await get(app, "/app.js", { headers: { "if-unmodified-since": "Mon, 30 Nov 2026 10:00:00 GMT" } });
    expect([changed.status, changed.body]).toEqual([412, ""]);
    const kept = await get(app, "/app.js", { headers: { "if-unmodified-since": "Tue, 01 Dec 2026 10:00:00 GMT" } });
    expect(kept.status).toBe(200);
    // The three HTTP date formats; ServeDir sent no ETag and ignored If-None-Match and If-Match.
    for (const date of ["Wed, 02 Dec 2026 10:00:00 GMT", "Wednesday, 02-Dec-26 10:00:00 GMT", "Wed Dec  2 10:00:00 2026"]) {
      expect([date, (await get(app, "/app.js", { headers: { "if-modified-since": date } })).status]).toEqual([date, 304]);
    }
    expect((await get(app, "/app.js", { headers: { "if-none-match": "*" } })).status).toBe(200);
    expect((await get(app, "/app.js", { headers: { "if-match": '"x"' } })).status).toBe(200);
    const both = { "if-none-match": '"x"', "if-modified-since": "Tue, 01 Dec 2026 10:00:00 GMT" };
    expect((await get(app, "/app.js", { headers: both })).status).toBe(304);
    expect((await get(app, "/app.js")).headers.get("etag")).toBeNull();
  });

  test("byte ranges", async () => {
    const { app } = site();
    const cases: [string, number, string, string | null][] = [
      ["bytes=0-2", 206, "012", "bytes 0-2/10"],
      ["bytes=7-", 206, "789", "bytes 7-9/10"],
      ["bytes=-3", 206, "789", "bytes 7-9/10"],
      ["bytes=8-100", 206, "89", "bytes 8-9/10"],
      // Several valid ranges: ServeDir's text; overlapping or reversed ones: no body.
      ["bytes=0-1,4-5", 416, "Cannot serve multipart range requests", "bytes */10"],
      ["bytes=0-5,4-6", 416, "", "bytes */10"],
      ["bytes=5-2", 416, "", "bytes */10"],
      ["bytes=12-", 416, "", "bytes */10"],
      ["bytes=-0", 416, "", "bytes */10"],
      // http-range-header 0.4.2: a suffix past the file, a leading zero and a blank after `=` are refused.
      ["bytes=-11", 416, "", "bytes */10"],
      ["bytes=01-2", 416, "", "bytes */10"],
      ["bytes= 0-2", 416, "", "bytes */10"],
      ["bytes=-10", 206, "0123456789", "bytes 0-9/10"],
      ["bytes=0-2, 5-6", 416, "Cannot serve multipart range requests", "bytes */10"],
      ["bytes=0-2,1-3", 416, "", "bytes */10"],
      ["bytes=0-2,5-4", 416, "", "bytes */10"],
      ["bytes=0-1,-11", 416, "", "bytes */10"],
      ["bytes=0-1,8-100", 416, "Cannot serve multipart range requests", "bytes */10"],
      ["bytes=+1-2", 416, "", "bytes */10"],
      ["bytes=0-0", 206, "0", "bytes 0-0/10"],
      ["bytes=0-18446744073709551616", 416, "", "bytes */10"],
      ["bytes=0-18446744073709551615", 206, "0123456789", "bytes 0-9/10"],
      ["Bytes=0-2", 416, "", "bytes */10"],
      ["items=0-2", 416, "", "bytes */10"],
    ];
    for (const [range, status, body, contentRange] of cases) {
      const answer = await get(app, "/ten.txt", { headers: { range } });
      expect([range, answer.status, answer.body, answer.headers.get("content-range")]).toEqual([
        range,
        status,
        body,
        contentRange,
      ]);
    }
    const several = await get(app, "/ten.txt", { headers: { range: "bytes=0-1,4-5" } });
    expect([several.headers.get("content-length"), several.headers.get("content-type")]).toEqual(["37", "text/plain"]);
    const part = await get(app, "/ten.txt", { headers: { range: "bytes=2-4" } });
    expect(part.headers.get("content-length")).toBe("3");
    expect(part.headers.get("content-type")).toBe("text/plain");
    const head = await get(app, "/ten.txt", { method: "HEAD", headers: { range: "bytes=2-4" } });
    expect([head.status, head.body, head.headers.get("content-range")]).toEqual([206, "", "bytes 2-4/10"]);
  });

  test("hashed assets are immutable and gzip when the client allows it (0.3.0)", async () => {
    const { dir, app } = site();
    const source = `export const big = ${JSON.stringify("chunk ".repeat(5000))};\n`;
    writeFileSync(join(dir, "assets", "index-Bx_9z-Q1.js"), source);
    writeFileSync(join(dir, "assets", "pdfium-C3dE4fG5.wasm"), new Uint8Array(4096));
    writeFileSync(join(dir, "assets", "KaTeX_Main-Dq_IR9rO.woff2"), "w2");
    const plain = new TextEncoder().encode(source);

    const zipped = await app.request("/assets/index-Bx_9z-Q1.js", { headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(zipped.status).toBe(200);
    expect(zipped.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(zipped.headers.get("vary")).toBe("accept-encoding");
    expect(zipped.headers.get("content-type")).toBe("text/javascript");
    const body = new Uint8Array(await zipped.arrayBuffer());
    expect(zipped.headers.get("content-length")).toBe(String(body.byteLength));
    expect(body.byteLength).toBeLessThan(plain.byteLength);
    expect(Bun.gunzipSync(body)).toEqual(plain);
    // The kept copy answers the next request too.
    const again = await app.request("/assets/index-Bx_9z-Q1.js", { headers: { "accept-encoding": "gzip" } });
    expect(Bun.gunzipSync(new Uint8Array(await again.arrayBuffer()))).toEqual(plain);

    for (const init of [{}, { headers: { "accept-encoding": "identity" } }, { headers: { "accept-encoding": "gzip;q=0, br" } }]) {
      const raw = await app.request("/assets/index-Bx_9z-Q1.js", init);
      expect(raw.headers.get("content-encoding")).toBeNull();
      expect(raw.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(raw.headers.get("content-length")).toBe(String(plain.byteLength));
      expect(new Uint8Array(await raw.arrayBuffer())).toEqual(plain);
    }
    const head = await app.request("/assets/index-Bx_9z-Q1.js", { method: "HEAD", headers: { "accept-encoding": "gzip" } });
    expect([head.status, head.headers.get("content-encoding"), await head.text()]).toEqual([200, "gzip", ""]);
    // A range is answered from the plain bytes, as before.
    const part = await get(app, "/assets/index-Bx_9z-Q1.js", { headers: { "accept-encoding": "gzip", range: "bytes=0-5" } });
    expect([part.status, part.body, part.headers.get("content-encoding")]).toEqual([206, "export", null]);

    const wasm = await app.request("/assets/pdfium-C3dE4fG5.wasm", { headers: { "accept-encoding": "gzip" } });
    expect(wasm.headers.get("content-encoding")).toBe("gzip");
    expect(Bun.gunzipSync(new Uint8Array(await wasm.arrayBuffer()))).toEqual(new Uint8Array(4096));
    const font = await get(app, "/assets/KaTeX_Main-Dq_IR9rO.woff2", { headers: { "accept-encoding": "gzip" } });
    expect([font.body, font.headers.get("content-encoding"), font.headers.get("vary")]).toEqual(["w2", null, null]);
    expect(font.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("hashed assets are compressed on zlib's threads, once for requests that come together", async () => {
    const { dir, app } = site();
    const names = ["pptx-Ab12Cd34.js", "xlsx-Ef56Gh78.js", "docx-Ij90Kl12.js"];
    const text = `export const x = ${JSON.stringify("bundle ".repeat(20_000))};`;
    for (const name of names) writeFileSync(join(dir, "assets", name), text);
    // A 7 MB editor bundle takes about 100 ms to compress: on the request thread that would hold every request.
    const onThread = spyOn(Bun, "gzipSync");
    const onWorkers = spyOn(zlib, "gzip");
    try {
      // Each bundle is asked for twice at once; the two share one compression.
      const asked = [...names, ...names].map((name) => app.request(`/assets/${name}`, { headers: { "accept-encoding": "gzip" } }));
      for (const answer of await Promise.all(asked)) {
        expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await answer.arrayBuffer())))).toBe(text);
      }
      expect([onThread.mock.calls.length, onWorkers.mock.calls.length]).toEqual([0, names.length]);
    } finally {
      onThread.mockRestore();
      onWorkers.mockRestore();
    }
  });

  test("index.html and unhashed files keep v0.2.5's headers: no Cache-Control, no gzip", async () => {
    const { app } = site();
    for (const uri of ["/", "/index.html", "/people/42", "/app.js", "/assets/logo.SVG", "/assets/nope-Bx_9z-Q1.js"]) {
      const page = await get(app, uri, { headers: { "accept-encoding": "gzip" } });
      expect([uri, page.headers.get("cache-control"), page.headers.get("content-encoding"), page.headers.get("vary")]).toEqual([
        uri,
        null,
        null,
        null,
      ]);
    }
    expect((await get(app, "/", { headers: { "accept-encoding": "gzip" } })).body).toBe("<html>shell</html>");
  });

  test("without index.html the fallback is an empty 404", async () => {
    const root = mkdtempSync(join(tmpdir(), "omz-web-"));
    scratch.push(root);
    const app = new Hono().all("*", webApp(root));
    const answer = await get(app, "/anything");
    expect([answer.status, answer.body]).toEqual([404, ""]);
  });

  test("last-modified is the file's time in whole seconds", async () => {
    const { dir, app } = site();
    const seconds = Math.floor(statSync(join(dir, "ten.txt")).mtimeMs / 1000);
    expect((await get(app, "/ten.txt")).headers.get("last-modified")).toBe(new Date(seconds * 1000).toUTCString());
  });

  test("content types as mime_guess 2.0.5 gave them", async () => {
    const { dir, app } = site();
    const types: [string, string][] = [
      ["index.html", "text/html"],
      ["app.js", "text/javascript"],
      ["app.mjs", "application/javascript"],
      ["style.css", "text/css"],
      ["data.json", "application/json"],
      ["app.js.map", "text/plain"],
      ["font.woff", "application/font-woff"],
      ["font.woff2", "font/woff2"],
      ["font.otf", "application/font-sfnt"],
      ["site.webmanifest", "application/manifest+json"],
      ["favicon.ico", "image/x-icon"],
      ["feed.xml", "text/xml"],
      ["mod.wasm", "application/wasm"],
      ["LOGO.PNG", "image/png"],
      ["readme.md", "text/markdown"],
      ["noext", "application/octet-stream"],
      ["file.", "application/octet-stream"],
      ["x.nope", "application/octet-stream"],
      ["x.323", "text/h323"],
      ["json", "application/octet-stream"],
      [".css", "application/octet-stream"],
      ["a.Svg", "image/svg+xml"],
      ["x.210", "application/octet-stream"],
    ];
    for (const [name] of types) writeFileSync(join(dir, "assets", name), "x");
    for (const [name, type] of types) {
      expect([name, (await get(app, `/assets/${name}`)).headers.get("content-type")]).toEqual([name, type]);
    }
  });
});

// The percent decoders (web.ts and core/hono.ts) against the v0.2.5 port they replace.

/// v0.2.5's `percent_decode(..).decode_utf8()`, as web.ts and core/hono.ts implemented it by hand.
function oldPercentDecode(text: string): string | null {
  const bytes = Buffer.from(text, "utf8");
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] as number;
    if (byte === 0x25 && isHex(bytes[i + 1]) && isHex(bytes[i + 2])) {
      out.push(Number.parseInt(String.fromCharCode(bytes[i + 1] as number, bytes[i + 2] as number), 16));
      i += 2;
    } else {
      out.push(byte);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(out));
  } catch {
    return null;
  }
}

function isHex(byte: number | undefined): boolean {
  return byte !== undefined && /^[0-9a-fA-F]$/.test(String.fromCharCode(byte));
}

/// Escapes and characters that cover every class: bad escapes, invalid UTF-8, overlong forms, surrogates (encoded
/// and lone), noncharacters, the BOM, `+`, NUL, and characters of one to four UTF-8 bytes.
const PIECES = [
  "a", "Z", "0", "-", ".", "_", "~", "+", " ", "=", "&", ";", ":", "@", "!", "*", "'", "(", ")", "$", ",",
  "%", "%%", "%2", "%4", "%a", "%zz", "%g0", "%0g", "%-1", "%+1", "% 1", "%41", "%2B", "%2b", "%25", "%2F",
  "%00", "%7F", "%7f", "%80", "%BF", "%C0%80", "%C1%BF", "%C2", "%C2%A9", "%c2%a9", "%DF%BF", "%E0%80%80",
  "%E0%A0%80", "%E2%82%AC", "%E2%82", "%ED%9F%BF", "%ED%A0%80", "%ED%BF%BF", "%EE%80%80", "%EF%BB%BF",
  "%EF%BF%BE", "%EF%BF%BF", "%F0%80%80%80", "%F0%90%80%80", "%F0%9F%98%80", "%F4%8F%BF%BF", "%F4%90%80%80",
  "%F5", "%F8%88%80%80%80", "%FE", "%FF", "%fe", "\uFEFF", "\u0000", "\u007F", "\u0080", "\u00FF", "é", "€", "😀",
  "\uD800", "\uDBFF", "\uDC00", "\uDFFF", "\uFFFD", "\uFFFF",
];

function lcg(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    // `Math.imul` keeps the product exact; the high bits, since the low bits of this generator repeat quickly.
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * n);
  };
}

/// A random string: listed pieces, `%XX` of a random byte in either case, and random characters up to U+FFFF.
function randomText(r: (n: number) => number, pieces: readonly string[], chars: boolean): string {
  let text = "";
  for (let k = 0, m = r(14); k < m; k++) {
    const pick = r(10);
    if (pick < 8) text += pieces[r(pieces.length)];
    else if (pick < 9) {
      const hex = r(256).toString(16).padStart(2, "0");
      text += `%${r(2) === 0 ? hex : hex.toUpperCase()}`;
    } else text += chars ? String.fromCharCode(r(0x10000)) : String.fromCharCode(0x20 + r(0x5f));
  }
  return text;
}

describe("percent decoding", () => {
  test("web.ts decodes 100,000 random strings as v0.2.5 did", () => {
    const r = lcg(9);
    let same = 0;
    const differ: string[] = [];
    for (let i = 0; i < 100_000; i++) {
      const text = randomText(r, PIECES, true);
      if (percentDecode(text) === oldPercentDecode(text)) same++;
      else if (differ.length < 5) differ.push(JSON.stringify(text));
    }
    expect([same, differ]).toEqual([100_000, []]);
  });

  test(
    "core/hono.ts path parameters decode 100,000 random segments as v0.2.5 did",
    async () => {
      const app = new Hono<OmzEnv>();
      app.onError(onError);
      app.get("/p/:name", (c) => c.text(pathParam(c, "name")));
      // A path segment as a request carries it: ASCII, without `/`, `?`, `#` or `\`.
      const pieces = PIECES.filter((piece) => /^[\x21-\x7e]+$/.test(piece));
      const r = lcg(11);
      let same = 0;
      let cases = 0;
      const differ: string[] = [];
      while (cases < 100_000) {
        const text = randomText(r, pieces, false).replaceAll(/[/?#\\]/g, "");
        const raw = new URL(`http://localhost/p/${text}`).pathname.slice(3);
        if (raw === "" || raw.includes("/")) continue;
        cases++;
        const want = oldPercentDecode(raw);
        const response = await app.request(`/p/${raw}`);
        const got = response.status === 200 ? await response.text() : response.status === 400 ? null : `${response.status}`;
        if (got === want) same++;
        else if (differ.length < 5) differ.push(`${JSON.stringify(raw)} want ${JSON.stringify(want)} got ${got}`);
      }
      expect([same, differ]).toEqual([100_000, []]);
    },
    120_000,
  );
});
