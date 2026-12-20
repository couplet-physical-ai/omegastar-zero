import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { OmzEnv } from "./hono.ts";
import { MimeError, MultipartForm, MultipartPart } from "./http-multipart.ts";
import { multipart } from "./multipart.ts";

/// What a receiver reads from a form: each part's name, file name, Content-Type and bytes (hex), through core's own
/// incoming parser.
type Received = [name: string, fileName: string | null, contentType: string | null, hex: string][];

async function receive(contentType: string, body: Uint8Array | ArrayBuffer): Promise<Received> {
  const app = new Hono<OmzEnv>();
  app.post("/", async (c) => {
    const fields = await multipart(c);
    return c.json(fields.map((f) => [f.name, f.filename, f.contentType, Buffer.from(f.data).toString("hex")]));
  });
  const response = await app.request("http://x/", { method: "POST", headers: { "content-type": contentType }, body });
  expect(response.status).toBe(200);
  return (await response.json()) as Received;
}

async function received(form: MultipartForm): Promise<Received> {
  const { body, contentType } = await form.encode();
  expect(contentType).toMatch(/^multipart\/form-data; boundary=\S+$/);
  return receive(contentType, body);
}

const hex = (text: string | Uint8Array) => Buffer.from(text).toString("hex");

describe("MultipartForm", () => {
  test("the sign engine upload: payload as a plain text field (no Content-Type), the PDF as a file", async () => {
    const payload = '{"title":"Contract","meta":{"subject":"é \\" \\\\"},"recipients":[]}';
    const pdf = new Uint8Array([...new TextEncoder().encode("%PDF-1.7\n"), 0, 13, 10, 45, 45, 255]);
    const file = MultipartPart.bytes(pdf).fileName("Contract.pdf").mimeStr("application/pdf");
    const json = MultipartPart.text(payload).mimeStr("application/json");
    const form = new MultipartForm().part("payload", json).part("file", file);
    expect(await received(form)).toEqual([
      ["payload", null, null, hex(payload)],
      ["file", "Contract.pdf", "application/pdf", hex(pdf)],
    ]);
  });

  test("the chat avatar: one image file", async () => {
    for (const [type, name] of [
      ["image/png", "avatar.png"],
      ["image/jpeg", "avatar.jpg"],
    ]) {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
      const form = new MultipartForm().part("file", MultipartPart.bytes(bytes).fileName(name!).mimeStr(type!));
      expect(await received(form)).toEqual([["file", name!, type!, hex(bytes)]]);
    }
  });

  test("a unicode file name and field name go as raw UTF-8", async () => {
    const form = new MultipartForm()
      .part("naïve name/x", MultipartPart.text("v"))
      .part("f", MultipartPart.bytes("x").fileName("résumé €.pdf").mimeStr("application/pdf"));
    expect(await received(form)).toEqual([
      ["naïve name/x", null, null, hex("v")],
      ["f", "résumé €.pdf", "application/pdf", hex("x")],
    ]);
  });

  test("text fields, a text file part and bytes without a file name", async () => {
    const form = new MultipartForm()
      .text("key1", "value1")
      .part("key2", MultipartPart.text("value2").mimeStr("image/bmp"))
      .part("key3", MultipartPart.text("value3").fileName("filename"))
      .part("raw", MultipartPart.bytes(new Uint8Array([0, 255])));
    expect(await received(form)).toEqual([
      ["key1", null, null, hex("value1")],
      ["key2", null, null, hex("value2")],
      ["key3", "filename", "application/octet-stream", hex("value3")],
      ["raw", "", "application/octet-stream", "00ff"],
    ]);
  });

  test("HTML form rules: quotes and line breaks in names are percent-encoded, text breaks become CRLF", async () => {
    const form = new MultipartForm()
      .part("t", MultipartPart.text("a\nb\rc"))
      .part('q"\r\n', MultipartPart.text("v"))
      .part("f", MultipartPart.bytes("x").fileName('a"b\\c.txt'));
    expect(await received(form)).toEqual([
      ["t", null, null, hex("a\r\nb\r\nc")],
      ["q%22%0D%0A", null, null, hex("v")],
      // The receiver decodes a file name's `%22`, as formData() does, so the name comes back whole.
      ["f", 'a"b\\c.txt', "application/octet-stream", hex("x")],
    ]);
  });

  test("mimeStr refuses what the mime crate refuses; the file's type is lower-cased", async () => {
    expect(() => MultipartPart.bytes("x").mimeStr("not a mime")).toThrow(MimeError);
    expect(() => MultipartPart.bytes("x").mimeStr("image/png; charset")).toThrow(MimeError);
    const png = MultipartPart.bytes("x").fileName("f").mimeStr("Image/PNG; Charset=UTF-8");
    const form = new MultipartForm().part("f", png);
    expect(await received(form)).toEqual([["f", "f", "image/png; charset=utf-8", hex("x")]]);
  });

  test("an empty form is the closing boundary alone", async () => {
    const form = new MultipartForm();
    expect(form.isEmpty()).toBe(true);
    const { body, contentType } = await form.encode();
    const boundary = contentType.slice("multipart/form-data; boundary=".length);
    expect(new TextDecoder().decode(body)).toBe(`--${boundary}--\r\n`);
    expect(await receive(contentType, body)).toEqual([]);
    expect(form.text("a", "1").isEmpty()).toBe(false);
  });

  test("a FormData converts with its entries as they are", async () => {
    const data = new FormData();
    data.append("a", "1");
    data.append("f", new File([new Uint8Array([1, 2])], "f.bin", { type: "application/octet-stream" }));
    data.append("b", new Blob(["x"], { type: "text/plain" }));
    expect(await received(MultipartForm.fromFormData(data))).toEqual([
      ["a", null, null, hex("1")],
      ["f", "f.bin", "application/octet-stream", "0102"],
      // Bun gives text types of a Blob a charset.
      ["b", "", "text/plain;charset=utf-8", hex("x")],
    ]);
  });

  test("toFormData is what fetch sends: the same fields reach the receiver", async () => {
    const pdf = MultipartPart.bytes("pdf").fileName("c.pdf").mimeStr("application/pdf");
    const form = new MultipartForm().text("a", "1").part("f", pdf);
    const request = new Request("http://x/", { method: "POST", body: form.toFormData() });
    const contentType = request.headers.get("content-type") ?? "";
    expect(await receive(contentType, await request.arrayBuffer())).toEqual([
      ["a", null, null, hex("1")],
      ["f", "c.pdf", "application/pdf", hex("pdf")],
    ]);
  });
});
