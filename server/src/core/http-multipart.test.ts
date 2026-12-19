import { describe, expect, test } from "bun:test";

import { genBoundary, MimeError, MultipartForm, MultipartPart } from "./http-multipart.ts";

const text = (form: MultipartForm): string => new TextDecoder().decode(form.bytes());

// reqwest 0.13.5's own multipart tests (async_impl/multipart.rs); stream parts are text parts here.
describe("multipart", () => {
  test("form_empty", () => {
    expect(new MultipartForm().bytes().byteLength).toBe(0);
  });

  test("stream_to_end", () => {
    const form = new MultipartForm("boundary")
      .part("reader1", MultipartPart.text("part1"))
      .part("key1", MultipartPart.text("value1"))
      .part("key2", MultipartPart.text("value2").mimeStr("image/bmp"))
      .part("reader2", MultipartPart.text("part2"))
      .part("key3", MultipartPart.text("value3").fileName("filename"));
    expect(text(form)).toBe(
      "--boundary\r\n" +
        'Content-Disposition: form-data; name="reader1"\r\n\r\n' +
        "part1\r\n" +
        "--boundary\r\n" +
        'Content-Disposition: form-data; name="key1"\r\n\r\n' +
        "value1\r\n" +
        "--boundary\r\n" +
        'Content-Disposition: form-data; name="key2"\r\n' +
        "Content-Type: image/bmp\r\n\r\n" +
        "value2\r\n" +
        "--boundary\r\n" +
        'Content-Disposition: form-data; name="reader2"\r\n\r\n' +
        "part2\r\n" +
        "--boundary\r\n" +
        'Content-Disposition: form-data; name="key3"; filename="filename"\r\n\r\n' +
        "value3\r\n--boundary--\r\n",
    );
  });

  test("stream_to_end_with_header", () => {
    const part = MultipartPart.text("value2").mimeStr("image/bmp").headers([["Hdr3", "/a/b/c"]]);
    const form = new MultipartForm("boundary").part("key2", part);
    expect(text(form)).toBe(
      "--boundary\r\n" +
        'Content-Disposition: form-data; name="key2"\r\n' +
        "Content-Type: image/bmp\r\n" +
        "hdr3: /a/b/c\r\n" +
        "\r\n" +
        "value2\r\n" +
        "--boundary--\r\n",
    );
  });

  test("correct_content_length", () => {
    const form = new MultipartForm("b").part("x", MultipartPart.bytes("some bytes data"));
    expect(form.bytes().byteLength).toBe(2 + 1 + 2 + 'Content-Disposition: form-data; name="x"'.length + 4 + 15 + 2 + 2 + 1 + 4);
  });

  test("header_percent_encoding", () => {
    const name = "start%'\"\r\nßend";
    const encode = (form: MultipartForm): string => text(form.part(name, MultipartPart.text(""))).split("\r\n")[1] ?? "";
    const pathSegment = new MultipartForm("b");
    expect(text(pathSegment.part(name, MultipartPart.text("")))).toContain(
      "Content-Disposition: form-data; name*=utf-8''start%25'%22%0D%0A%C3%9Fend\r\n",
    );
    expect(encode(new MultipartForm("b").percentEncodeAttrChars())).toBe(
      "Content-Disposition: form-data; name*=utf-8''start%25%27%22%0D%0A%C3%9Fend",
    );
    expect(encode(new MultipartForm("b").percentEncodeNoop())).toBe('Content-Disposition: form-data; name="start%\'"');
  });

  test("the boundary is four 64-bit hex words", () => {
    expect(genBoundary()).toMatch(/^[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/);
    expect(new MultipartForm().contentType()).toMatch(/^multipart\/form-data; boundary=[0-9a-f]{16}(-[0-9a-f]{16}){3}$/);
  });

  test("mime_str lower-cases as mime displays it and refuses what mime refuses", () => {
    const form = new MultipartForm("b").part("f", MultipartPart.bytes("x").mimeStr("Image/PNG; Charset=UTF-8"));
    expect(text(form)).toContain("Content-Type: image/png; charset=utf-8\r\n");
    expect(() => MultipartPart.text("x").mimeStr("not a mime")).toThrow(MimeError);
  });

  test("file names escape backslashes, quotes and line breaks", () => {
    const form = new MultipartForm("b").part("f", MultipartPart.text("").fileName('a\\b"c\rd\ne'));
    expect(text(form)).toContain('filename="a\\\\b\\"c\\\rd\\\ne"');
  });
});
