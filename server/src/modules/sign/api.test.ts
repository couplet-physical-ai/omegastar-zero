// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { personApp } from "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { type Context, Hono, type MiddlewareHandler } from "hono";

import { Actor, Multipart, type OmzEnv, OmzError } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import type { Paging } from "./api.ts";

const {
  MAX_PDF,
  MULTIPART_BODY_LIMIT,
  checkPdf,
  pagingNext,
  pagingPage,
  pagingPerPage,
  readUpload,
  routeBodyLimit,
  uploadBodyLimit,
} = await import("./api.ts");
const documents = await import("./documents.ts");
const templates = await import("./templates.ts");

async function readRoute(c: Context<OmzEnv>): Promise<Response> {
  const upload = await readUpload(Multipart.from(c), routeBodyLimit(c));
  return c.json({ title: upload.title, file_name: upload.file_name, size: upload.pdf.length });
}

/// A route that reads an upload under `limit`, as the upload routes do; it answers what it read.
function uploadRoute(limit: MiddlewareHandler<OmzEnv> | null = uploadBodyLimit): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError((error) => {
    if (error instanceof OmzError) return error.toResponse();
    throw error;
  });
  if (limit === null) app.post("/upload", readRoute);
  else app.post("/upload", limit, readRoute);
  return app;
}

/// Posts `body` (with `headers`) to an [`uploadRoute`]: the status and the JSON answer.
async function post(body: RequestInit["body"], headers: Record<string, string> = {}, limit?: MiddlewareHandler<OmzEnv> | null) {
  const res = await uploadRoute(limit).request("/upload", { method: "POST", body, headers });
  return [res.status, await res.json()] as const;
}

/// 422 `sign_invalid` with exactly this message.
function signInvalidText(message: string) {
  return { error: { code: "sign_invalid", message, hint: "Fix the value and try again." } };
}

/// v0.2.5 wrote axum's `MultipartError` with `{error}`: one text, whatever multer's reason was.
const PARSING = "Error parsing `multipart/form-data` request";

/// The error body of `sign_invalid` on `field`, whatever the reader's wording.
function signInvalid(field: string) {
  return { error: expect.objectContaining({ code: "sign_invalid", message: expect.stringMatching(new RegExp(`^${field}: `)) }) };
}

/// A PDF of `size` bytes: the magic, then filler.
function pdf(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  return bytes;
}

function form(file: Uint8Array<ArrayBuffer>): FormData {
  const out = new FormData();
  out.append("file", new File([file], "Big.pdf", { type: "application/pdf" }));
  return out;
}

const BOUNDARY = "XyZ";
const MULTIPART = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };

/// A multipart body by hand: each part's header lines and data, then the closing boundary unless `close` is false.
function raw(parts: [string[], string | Uint8Array][], close = true): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const text = (s: string) => chunks.push(new TextEncoder().encode(s));
  for (const [headers, data] of parts) {
    text(`--${BOUNDARY}\r\n${headers.join("\r\n")}\r\n\r\n`);
    if (typeof data === "string") text(data);
    else chunks.push(data);
    text("\r\n");
  }
  if (close) text(`--${BOUNDARY}--\r\n`);
  return new Uint8Array(Buffer.concat(chunks));
}

const fileHeader = (name = "a.pdf") => [`Content-Disposition: form-data; name="file"; filename="${name}"`, "Content-Type: application/pdf"];
const textHeader = (name: string) => [`Content-Disposition: form-data; name="${name}"`];

/// A PDF with every byte value after its magic, line breaks and boundary-like dashes included (a sender never
/// picks a boundary that its data holds after a line break).
function binaryPdf(): Uint8Array<ArrayBuffer> {
  const tail = new Uint8Array(4 * 256);
  for (let i = 0; i < tail.length; i += 1) tail[i] = i % 256;
  const text = new TextEncoder();
  return new Uint8Array(Buffer.concat([text.encode("%PDF-1.7\r\n--XyY\r\n-XyZ--XyZ"), tail, text.encode("\r\n--\r\n%%EOF")]));
}

/// A body stream that sends `first`, then fails as a client that goes away mid-upload.
function breaksOff(first: Uint8Array): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new Error("connection reset"));
      else {
        sent = true;
        controller.enqueue(first);
      }
    },
  });
}

describe("api", () => {
  test("pages follow the cursor", () => {
    const first: Paging = {};
    expect([pagingPage(first), pagingPerPage(first)]).toEqual([1, 50]);
    expect(pagingNext(first, 3)).toBe("2");
    const last: Paging = { cursor: "3", limit: 500, q: null };
    expect([pagingPage(last), pagingPerPage(last)]).toEqual([3, 100]);
    expect(pagingNext(last, 3)).toBeNull();
    const odd: Paging = { cursor: "x", limit: 0, q: null };
    expect([pagingPage(odd), pagingPerPage(odd)]).toEqual([1, 1]);
  });

  test("only pdfs get through", () => {
    expect(() => checkPdf(new TextEncoder().encode("%PDF-1.7\n..."))).not.toThrow();
    expect(() => checkPdf(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toThrow();
    expect(() => checkPdf(new Uint8Array(MAX_PDF + 1).fill(0x25))).toThrow();
  });

  test("an upload names itself after its file and is checked", async () => {
    const blank = new FormData();
    blank.append("file", new File(["%PDF-1.7\n"], "Offer letter.pdf", { type: "application/pdf" }));
    blank.append("title", "  ");
    expect(await post(blank)).toEqual([200, { title: "Offer letter", file_name: "Offer letter.pdf", size: 9 }]);
    // `title` is optional; without it the file name names the upload, every trailing `.pdf` then `.PDF` cut.
    expect(await post(raw([[fileHeader("Lease.pdf.PDF"), "%PDF-1.7\n"]]), MULTIPART)).toEqual([
      200,
      { title: "Lease.pdf", file_name: "Lease.pdf.PDF", size: 9 },
    ]);
    // A `file` part without a file name is `document.pdf`.
    expect(await post(raw([[textHeader("file"), "%PDF-1.7\n"]]), MULTIPART)).toEqual([
      200,
      { title: "document", file_name: "document.pdf", size: 9 },
    ]);
    // A title is trimmed and wins, before or after the file.
    const titled = new FormData();
    titled.append("title", " Lease ");
    titled.append("file", new File(["%PDF-1.7\n"], "a.pdf"));
    expect((await post(titled))[1]).toMatchObject({ title: "Lease", file_name: "a.pdf" });
    // No file: 422 on `file`.
    const none = new FormData();
    none.append("title", "x");
    expect(await post(none)).toEqual([422, signInvalid("file")]);
  });

  test("unknown fields are skipped unread and the last file counts", async () => {
    const body = raw([
      [textHeader("notes"), "not a pdf"],
      [["Content-Disposition: form-data"], "no name"],
      [["X-Other: 1"], "no disposition"],
      [fileHeader("first.pdf"), "PK\x03\x04"],
      [textHeader("file"), "%PDF-1.4\n"],
      [textHeader("extra"), new Uint8Array(1000).fill(0xff)],
    ]);
    // The second `file` replaces the first one's bytes; it has no file name, so the first one's name stays.
    expect(await post(body, MULTIPART)).toEqual([200, { title: "first", file_name: "first.pdf", size: 9 }]);
  });

  test("an empty or non-pdf file is refused on file", async () => {
    expect(await post(raw([[fileHeader(), ""]]), MULTIPART)).toEqual([422, signInvalid("file")]);
    expect(await post(raw([[fileHeader(), "%PDF"]]), MULTIPART)).toEqual([422, signInvalid("file")]);
    expect(await post(raw([[fileHeader(), "PK\x03\x04 a zip"]]), MULTIPART)).toEqual([422, signInvalid("file")]);
  });

  test("a request that is no multipart form is 400", async () => {
    const kinds: Record<string, string>[] = [
      { "content-type": "application/json" },
      { "content-type": "multipart/form-data" },
      { "content-type": "multipart/mixed; boundary=XyZ" },
      {},
    ];
    for (const headers of kinds) {
      const [status, body] = await post("{}", headers);
      expect(status).toBe(400);
      expect(body).toMatchObject({ error: { code: "bad_request" } });
    }
  });

  test("an upload that breaks off or is malformed is 422", async () => {
    const file = signInvalidText(`file: the upload broke off: ${PARSING}`);
    const whole = raw([[fileHeader(), pdf(4096)]]);
    // The body ends before the closing boundary, or in the middle of the file.
    expect(await post(raw([[fileHeader(), pdf(4096)]], false), MULTIPART)).toEqual([422, file]);
    expect(await post(whole.subarray(0, 2000), MULTIPART)).toEqual([422, file]);
    // The client goes away mid-body.
    expect(await post(breaksOff(whole.subarray(0, 2000)), MULTIPART)).toEqual([422, file]);
    // ... or while the title is read.
    const title = raw([[textHeader("title"), "x".repeat(4096)]]);
    expect(await post(breaksOff(title.subarray(0, 1000)), MULTIPART)).toEqual([422, signInvalidText(`title: ${PARSING}`)]);
    // Malformed: no boundary in the body, broken part headers.
    expect(await post("just some text", MULTIPART)).toEqual([422, file]);
    expect(await post(`--${BOUNDARY}\r\nbroken header\r\n\r\n%PDF-\r\n--${BOUNDARY}--\r\n`, MULTIPART)).toEqual([422, file]);
  });

  test("the upload routes take a 20 MiB pdf", async () => {
    expect(MULTIPART_BODY_LIMIT).toBe(MAX_PDF + (1 << 20));
    // A 3 MiB PDF gets past the body limit and is read whole.
    expect(await post(form(pdf(3 << 20)))).toEqual([200, { title: "Big", file_name: "Big.pdf", size: 3 << 20 }]);
    // The largest PDF the contract accepts fits with its form around it.
    const [status, largest] = await post(form(pdf(MAX_PDF)));
    expect(status).toBe(200);
    expect((largest as { size: number }).size).toBe(MAX_PDF);
    // A route without the raise keeps axum's 2 MiB default: the upload breaks off.
    expect(await post(form(pdf(3 << 20)), {}, null)).toEqual([422, signInvalidText(`file: the upload broke off: ${PARSING}`)]);
  });

  test("a body over 20 MiB is refused as too large", async () => {
    const tooLarge = {
      error: { code: "sign_invalid", message: "file: is larger than 20 MiB", hint: "Upload a smaller PDF." },
    };
    // Over the PDF limit but inside the body limit: the PDF check refuses it.
    expect(await post(form(pdf(MAX_PDF + 1)))).toEqual([413, tooLarge]);
    // Over the body limit: refused the same way while it is read, in the file or in another field.
    expect(await post(form(pdf(MULTIPART_BODY_LIMIT + 1)))).toEqual([413, tooLarge]);
    const padded = raw([[textHeader("notes"), new Uint8Array(MULTIPART_BODY_LIMIT)], [fileHeader(), "%PDF-"]]);
    expect(await post(padded, MULTIPART)).toEqual([413, tooLarge]);
  });

  test("documents and templates raise the limit on their upload routes", () => {
    const state = testState([]);
    for (const [router, path] of [
      [documents.routes(state), "/api/v1/sign/documents"],
      [templates.routes(state), "/api/v1/sign/templates"],
    ] as const) {
      const limited = router.routes.filter((route) => route.handler === uploadBodyLimit);
      expect(limited.map((route) => [route.method, route.path])).toEqual([["POST", path]]);
    }
  });

  test("the multipart extractor answers before the permission check", async () => {
    const { spec } = await import("./index.ts");
    const nobody = Actor.user({ id: "0190b7a2-6c4e-7a00-8000-0000000000a2", email: "n@example.com", roles: [] });
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(nobody) }));
    for (const route of ["documents", "templates"]) {
      const status = async (headers: Record<string, string>) =>
        (await app.request(`/api/v1/sign/${route}`, { method: "POST", body: raw([[fileHeader(), "%PDF-"]]), headers })).status;
      expect(await status({ "content-type": "application/json" })).toBe(400);
      expect(await status({ "content-type": "multipart/form-data" })).toBe(400);
      // A multipart form gets past the extractor to the permission check.
      expect(await status(MULTIPART)).toBe(403);
    }
  });

  // End to end on the real routes: what reaches the engine, and the answers before it is called.
  test.skipIf(process.env.OMZ_TEST_DATABASE_URL === undefined)(
    "the upload routes hand the engine the uploaded bytes unchanged",
    async () => {
      const created: { path: string; name: string; bytes: Uint8Array; payload: unknown }[] = [];
      const engine = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (!path.endsWith("/create")) return new Response("{}", { status: 404 });
          const sent = await request.formData();
          const file = sent.get("file") as File;
          created.push({
            path,
            name: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
            payload: JSON.parse(String(sent.get("payload"))),
          });
          return Response.json({ id: 7 });
        },
      });
      const signed = await personApp(`127.0.0.1:${engine.port}`);
      try {
        expect(signed).not.toBeNull();
        if (signed === null) return;
        const bytes = binaryPdf();
        for (const route of ["documents", "templates"]) {
          const body = raw([
            [textHeader("title"), " Lease "],
            [textHeader("notes"), "skipped"],
            [fileHeader("lease.pdf"), bytes],
          ]);
          await signed.app.request(`/api/v1/sign/${route}`, { method: "POST", body, headers: MULTIPART });
          const answer = async (init: RequestInit) => {
            const res = await signed.app.request(`/api/v1/sign/${route}`, { method: "POST", ...init });
            return [res.status, await res.json()] as const;
          };
          // Refused uploads never reach the engine.
          expect((await answer({ body: "{}", headers: { "content-type": "application/json" } }))[0]).toBe(400);
          expect(await answer({ body: form(pdf(MAX_PDF + 1)) })).toEqual([
            413,
            { error: expect.objectContaining({ code: "sign_invalid", message: "file: is larger than 20 MiB" }) },
          ]);
          expect(await answer({ body: raw([[fileHeader(), bytes]], false), headers: MULTIPART })).toEqual([
            422,
            signInvalid("file"),
          ]);
          expect(await answer({ body: raw([[fileHeader(), "PK"]]), headers: MULTIPART })).toEqual([422, signInvalid("file")]);
        }
        expect(created.map(({ path, name, payload }) => [path, name, payload])).toEqual([
          ["/api/v2/document/create", "lease.pdf", { meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" }, title: "Lease" }],
          ["/api/v2/template/create", "lease.pdf", { meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" }, title: "Lease" }],
        ]);
        for (const { bytes: sent } of created) expect(Buffer.from(sent).equals(Buffer.from(bytes))).toBe(true);
      } finally {
        engine.stop(true);
        await signed?.close();
      }
    },
  );
  // A file name with quotes and non-ASCII letters reaches the engine whole, in each way a client writes it. The engine
  // (Node's FormData parser) refused the `\"` form v0.2.5 sent, so the name goes out WHATWG-encoded.
  test("a quoted non-ASCII file name reaches the engine", async () => {
    const sent: { disposition: string; title: unknown }[] = [];
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/create")) return Response.json({});
        const text = Buffer.from(await request.arrayBuffer()).toString("utf8");
        const disposition = /Content-Disposition: form-data; name="file"; filename="[^\r\n]*"/.exec(text)?.[0] ?? "";
        const payload = /name="payload"\r\n(?:[^\r\n]*\r\n)*?\r\n([^\r\n]*)/.exec(text)?.[1] ?? "null";
        sent.push({ disposition, title: (JSON.parse(payload) as { title?: unknown } | null)?.title });
        return Response.json({ id: 7 });
      },
    });
    const signed = await personApp(`127.0.0.1:${engine.port}`);
    try {
      // Without OMZ_TEST_DATABASE_URL there is no person to sign in as; the env-gated runner covers it.
      if (signed === null) return;
      // The three ways clients send such a name: a `\"` escape (curl), RFC 5987 `filename*` and the browser's `%22`.
      const styles = [
        `filename="R\u00e9sum\u00e9 \\"final\\" \u65e5\u672c \u00f1.pdf"`,
        `filename="R_sum_ _final_ __ _.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22%20%E6%97%A5%E6%9C%AC%20%C3%B1.pdf`,
        `filename="R\u00e9sum\u00e9 %22final%22 \u65e5\u672c \u00f1.pdf"`,
      ];
      for (const route of ["documents", "templates"]) for (const style of styles) {
        const header = [`Content-Disposition: form-data; name="file"; ${style}`, "Content-Type: application/pdf"];
        const body = raw([[header, binaryPdf()]]);
        const res = await signed.app.request(`/api/v1/sign/${route}`, { method: "POST", body, headers: MULTIPART });
        expect(res.status).toBe(201);
      }
      const name = 'Content-Disposition: form-data; name="file"; filename="R\u00e9sum\u00e9 %22final%22 \u65e5\u672c \u00f1.pdf"';
      const title = 'R\u00e9sum\u00e9 "final" \u65e5\u672c \u00f1';
      expect(sent).toEqual(Array.from({ length: 6 }, () => ({ disposition: name, title })));
    } finally {
      engine.stop(true);
      await signed?.close();
    }
  });
});
