import { describe, expect, test } from "bun:test";

import { Actor, newId, OmzError } from "../../core/index.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { photoResponse, splitName, updateFields, validateDescription } from "./handlers.ts";
import { spec } from "./index.ts";
import type { UpdatePerson } from "./model.ts";
import { etag, MAX_PHOTO_BYTES } from "./photo.ts";

describe("handlers", () => {
  test("split_name_preserves_everything_after_the_first_space", () => {
    expect(splitName("Ada Lovelace Byron")).toEqual(["Ada", "Lovelace Byron"]);
    expect(splitName("Ada")).toEqual(["Ada", ""]);
  });

  test("update_field_names_report_each_supplied_property", () => {
    const update = {
      name: "A",
      title: "T",
      department_id: null,
      manager_id: newId(),
      phone: "P",
      location: "L",
      timezone: "Z",
      pronouns: "they",
      bio: "B",
      status_text: "S",
      status_emoji: ":x:",
      start_date: "2026-01-01",
    } as UpdatePerson;
    expect(updateFields(update)).toEqual([
      "name",
      "title",
      "department_id",
      "manager_id",
      "phone",
      "location",
      "timezone",
      "pronouns",
      "bio",
      "status_text",
      "status_emoji",
      "start_date",
    ]);
    expect(updateFields({} as UpdatePerson)).toEqual([]);
  });

  test("descriptions_accept_the_limit_and_reject_longer_text", () => {
    expect(() => validateDescription("d".repeat(2000))).not.toThrow();
    let error: unknown;
    try {
      validateDescription("d".repeat(2001));
    } catch (thrown) {
      error = thrown;
    }
    if (!(error instanceof OmzError) || error.kind !== "invalid") {
      throw new Error("a long description is an invalid field");
    }
    expect(error.code).toBe("invalid_description");
    expect(error.fields?.["description"]).toBe("Use at most 2000 characters");
  });

  test("photo_response_handles_matching_wildcard_and_stale_etags", async () => {
    const id = newId();
    const entityTag = etag(id, 3);
    const headers = new Headers();
    headers.set("if-none-match", entityTag);
    let response = photoResponse(id, 3, new Uint8Array([1, 2, 3]), "image/png", headers);
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(entityTag);
    expect((await response.arrayBuffer()).byteLength).toBe(0);

    headers.set("if-none-match", "*");
    response = photoResponse(id, 3, new Uint8Array([1]), "image/png", headers);
    expect(response.status).toBe(304);

    headers.set("if-none-match", "stale");
    response = photoResponse(id, 3, new Uint8Array([1, 2, 3]), "image/png", headers);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
});

// `upload_photo` over axum's `Multipart` (multer 3.1)
//
// Each case uses the server's router and handler without a database.
// A body with an allowed `file` field reaches the store and returns 503 `not_ready` when the parser accepts it.

const PERSON = newId();
const PHOTO_PATH = `/api/v1/people/${PERSON}/photo`;
const B = "photo-boundary";
const FORM = `multipart/form-data; boundary=${B}`;
const DISPOSITION = 'Content-Disposition: form-data; name="file"; filename="p.png"';

type Answer = [status: number, code: string | undefined, message: string | undefined];

/// A multipart extractor refuses a Content-Type without a usable boundary with 400 `bad_request`.
/// Wording follows the multipart library and is not pinned.
const BOUNDARY_TEXT = expect.any(String) as unknown as string;
const ACCEPTED: Answer = [503, "not_ready", "the server is not set up yet"];
const EXPECTED_FILE: Answer = [400, "invalid_multipart", "expected one multipart file field named file"];
const UNREADABLE: Answer = [
  400,
  "invalid_multipart",
  "multipart upload could not be read: Error parsing `multipart/form-data` request",
];
const WRONG_TYPE: Answer = [400, "invalid_photo_type", "Choose a PNG, JPEG or WebP image"];

function server(actor = Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] })) {
  return router(testState([spec()], { authenticator: fixedAuthenticator(actor) }));
}

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "latin1"));

/// One part: header lines, the data, the CRLF before the next delimiter.
const part = (headers: string[], data = "PNGDATA"): string => `--${B}\r\n${headers.map((h) => `${h}\r\n`).join("")}\r\n${data}\r\n`;
const filePart = (type = "image/png", data = "PNGDATA"): string => part([DISPOSITION, `Content-Type: ${type}`], data);
const close = `--${B}--\r\n`;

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

async function upload(
  body: string | Uint8Array | ReadableStream<Uint8Array> | null,
  contentType: string | null = FORM,
  method = "POST",
): Promise<Answer> {
  const headers = new Headers();
  if (contentType !== null) headers.set("content-type", contentType);
  const payload = typeof body === "string" ? bytes(body) : body;
  const init: RequestInit & { duplex?: "half" } = { method, headers, body: payload };
  if (payload instanceof ReadableStream) init.duplex = "half";
  const response = await server().request(new Request(`http://localhost${PHOTO_PATH}`, init));
  const text = await response.text();
  if (text === "") return [response.status, undefined, undefined];
  const error = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
  return [response.status, error?.code, error?.message];
}

/// An upload whose file part has this Content-Disposition line.
const named = (disposition: string): Promise<Answer> => upload(part([disposition, "Content-Type: image/png"]) + close);

/// `n` extra header lines.
const extra = (n: number): string[] => Array.from({ length: n }, (_, i) => `X-${i}: v`);

describe("upload_photo multipart", () => {
  test("the_content_type_needs_multipart_form_data_with_a_boundary", async () => {
    const rejected: Answer = [400, "bad_request", BOUNDARY_TEXT];
    const body = filePart() + close;
    expect(await upload(body, null)).toEqual(rejected);
    expect(await upload(body, "multipart/form-data")).toEqual(rejected);
    expect(await upload(body, `multipart/mixed; boundary=${B}`)).toEqual(rejected);
    expect(await upload(body, `multipart/form-data; boundary=${B} x`)).toEqual(rejected);
    expect(await upload(body, `multipart/form-data; boundary="${B}`)).toEqual(rejected);
    expect(await upload(body, `multipart/form-data; boundary=${B}\u00e9`)).toEqual(rejected);
    expect(await upload(body, "multipart/form-data; boundary=photo-BOUNDARY")).toEqual(UNREADABLE);
  });

  test("the_boundary_is_read_as_mime_parses_it", async () => {
    const body = filePart() + close;
    expect(await upload(body, `Multipart/Form-Data; BOUNDARY=${B}`)).toEqual(ACCEPTED);
    expect(await upload(body, `multipart/form-data+x; boundary=${B}`)).toEqual(ACCEPTED);
    expect(await upload(body, `multipart/form-data; charset=utf-8; boundary="${B}"  ; a=b`)).toEqual(ACCEPTED);
    const spaced = 'multipart/form-data; boundary="a b"';
    expect(await upload(part([DISPOSITION, "Content-Type: image/png"]).replaceAll(B, "a b") + "--a b--", spaced)).toEqual(
      ACCEPTED,
    );
  });

  test("the_part_content_type_is_mime_normalized_and_none_when_unparseable", async () => {
    expect(await upload(filePart("IMAGE/PNG") + close)).toEqual(ACCEPTED);
    expect(await upload(filePart("image/png;") + close)).toEqual(ACCEPTED);
    expect(await upload(filePart("image/png; ") + close)).toEqual(ACCEPTED);
    expect(await upload(filePart("image/png; charset=UTF-8") + close)).toEqual(WRONG_TYPE);
    expect(await upload(filePart("image/gif") + close)).toEqual(WRONG_TYPE);
    expect(await upload(filePart("image png") + close)).toEqual(EXPECTED_FILE);
    expect(await upload(filePart("image/png\u00e9") + close)).toEqual(EXPECTED_FILE);
    expect(await upload(part([DISPOSITION]) + close)).toEqual(EXPECTED_FILE);
    expect(await upload(filePart("image/png", "") + close)).toEqual([
      400,
      "invalid_photo_size",
      "Choose an image of at most 5 MB",
    ]);
  });

  test("the_field_name_follows_multer", async () => {
    expect(await named("Content-Disposition: form-data; name=file")).toEqual(ACCEPTED);
    expect(await named("Content-Disposition: form-data; name  =  file  ")).toEqual(ACCEPTED);
    expect(await named('Content-Disposition: form-data; filename="x"; name="file"')).toEqual(ACCEPTED);
    expect(await named('content-disposition: form-data;name="file"')).toEqual(ACCEPTED);
    expect(await named('Content-Disposition: form-data; NAME="file"')).toEqual(EXPECTED_FILE);
    expect(await named('Content-Disposition: form-data; xname="file"')).toEqual(EXPECTED_FILE);
    expect(await named('Content-Disposition: form-data; name="file\\""')).toEqual(EXPECTED_FILE);
    expect(await named('Content-Disposition: form-data; name="file')).toEqual(EXPECTED_FILE);
    expect(await named('Content-Disposition: form-data; name="fil\u00e9"')).toEqual(EXPECTED_FILE);
  });

  // multer reads the name with `str::from_utf8`, which keeps a leading U+FEFF, so `\u{feff}file` is not `file`.
  test("a_byte_order_mark_is_part_of_the_name", async () => {
    const bom = part(['Content-Disposition: form-data; name="\u00ef\u00bb\u00bffile"', "Content-Type: image/png"]);
    expect(await upload(bom + close)).toEqual(EXPECTED_FILE);
  });

  test("parts_without_a_name_or_headers_are_skipped", async () => {
    expect(await upload(part(["Content-Disposition: form-data"]) + filePart() + close)).toEqual(ACCEPTED);
    expect(await upload(part(["Content-Type: text/plain"]) + filePart() + close)).toEqual(ACCEPTED);
    // A part with no headers: its header block runs to the next blank line, the file part's, and swallows it.
    expect(await upload(`--${B}\r\n\r\nskip\r\n` + filePart() + close)).toEqual(EXPECTED_FILE);
    // No headers and no data: the blank line ends the header block, so the data runs into the delimiter.
    expect(await upload(`--${B}\r\n\r\n\r\n` + close)).toEqual(UNREADABLE);
  });

  test("one_file_field_only", async () => {
    expect(await upload(filePart() + filePart() + close)).toEqual(EXPECTED_FILE);
    expect(await upload(close)).toEqual(EXPECTED_FILE);
    expect(await upload(part(['Content-Disposition: form-data; name="other"']) + close)).toEqual(EXPECTED_FILE);
  });

  test("preamble_padding_and_epilogue", async () => {
    expect(await upload(`preamble\r\n${filePart()}${close}epilogue`)).toEqual(ACCEPTED);
    expect(await upload(`xx--${B}\r\n${DISPOSITION}\r\nContent-Type: image/png\r\n\r\nPNG\r\n${close}`)).toEqual(ACCEPTED);
    expect(await upload(filePart().replace(`--${B}\r\n`, `--${B} \t \r\n`) + close)).toEqual(ACCEPTED);
    expect(await upload(filePart().replace(`--${B}\r\n`, `--${B} x\r\n`) + close)).toEqual(UNREADABLE);
    expect(await upload(filePart().replace(`--${B}\r\n`, `--${B}\n`) + close)).toEqual(UNREADABLE);
    expect(await upload(filePart() + `--${B}--`)).toEqual(ACCEPTED);
    expect(await upload(filePart() + `--${B}-`)).toEqual(UNREADABLE);
  });

  test("a_missing_closing_boundary_is_an_error", async () => {
    expect(await upload(filePart())).toEqual(UNREADABLE);
    expect(await upload(filePart() + `--${B}`)).toEqual(UNREADABLE);
    expect(await upload(`--${B}\r\n${DISPOSITION}\r\nContent-Type: image/png\r\n\r\nPNG`)).toEqual(UNREADABLE);
    expect(await upload(`--${B}\r\n${DISPOSITION}\r\n`)).toEqual(UNREADABLE);
    expect(await upload("")).toEqual(UNREADABLE);
    expect(await upload("no boundary here")).toEqual(UNREADABLE);
    expect(await upload(null)).toEqual(UNREADABLE);
  });

  test("part_headers_follow_httparse", async () => {
    expect(await upload(part([...extra(30), DISPOSITION, "Content-Type: image/png"]) + close)).toEqual(ACCEPTED);
    expect(await upload(part([...extra(31), DISPOSITION, "Content-Type: image/png"]) + close)).toEqual(UNREADABLE);
    // Bare LF line ends, the last Content-Type wins, empty values and trailing white space.
    const lf = `--${B}\r\n${DISPOSITION}\nContent-Type: image/gif\nX-Empty:\nContent-Type: image/png \t\r\n\r\nPNG\r\n`;
    expect(await upload(lf + close)).toEqual(ACCEPTED);
    expect(await upload(part([DISPOSITION, "Content-Type :image/png"]) + close)).toEqual(UNREADABLE);
    expect(await upload(part(["Content-Disposition: form-data;", ' name="file"', "Content-Type: image/png"]) + close)).toEqual(
      UNREADABLE,
    );
    expect(await upload(part([DISPOSITION, "Content-Type: image/png", "X-Nul: a\u0000b"]) + close)).toEqual(UNREADABLE);
    expect(await upload(part([DISPOSITION, "Content-Type: image/png", "X-Cr: a\rb"]) + close)).toEqual(UNREADABLE);
    expect(await upload(part([DISPOSITION, "Content-Type: image/png", "X-Latin: caf\u00e9"]) + close)).toEqual(ACCEPTED);
  });

  test("the_body_limit_applies_to_the_bytes_read", async () => {
    const form = bytes(filePart() + close);
    const over = new Uint8Array(MAX_PHOTO_BYTES);
    // The closing boundary arrives before the chunk that crosses the limit: the form is complete.
    expect(await upload(chunked([form, over]))).toEqual(ACCEPTED);
    // The parser still needs data when the crossing chunk comes: dropped, the stream fails.
    expect(await upload(chunked([bytes(filePart()), over]))).toEqual(UNREADABLE);
    expect(await upload(chunked([bytes(`--${B}\r\n${DISPOSITION}`), over]))).toEqual(UNREADABLE);
    // One chunk over the limit is dropped whole, even with a complete form in it.
    const whole = new Uint8Array(MAX_PHOTO_BYTES + 1);
    whole.set(form);
    expect(await upload(chunked([whole]))).toEqual(UNREADABLE);
    // A body of exactly the limit is read to its end; one byte more fails.
    const preamble = (size: number) => new Uint8Array(size - form.length);
    expect(await upload(chunked([preamble(MAX_PHOTO_BYTES), form]))).toEqual(ACCEPTED);
    expect(await upload(chunked([preamble(MAX_PHOTO_BYTES + 1), form]))).toEqual(UNREADABLE);
  });

  test("a_body_that_breaks_off_is_an_error", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(filePart()));
        controller.error(new Error("connection reset"));
      },
    });
    expect(await upload(stream)).toEqual(UNREADABLE);
  });

  test("a_known_path_with_another_method_is_405_with_allow", async () => {
    const app = server();
    for (const [method, path, allow] of [
      ["PUT", PHOTO_PATH, "GET,HEAD,POST,DELETE"],
      ["PUT", "/api/v1/people", "GET,HEAD,POST"],
      ["PUT", `/api/v1/people/${PERSON}`, "GET,HEAD,PATCH,DELETE"],
      ["GET", "/api/v1/people/invites/open", "POST"],
      ["PATCH", `/api/v1/people/teams/${PERSON}/members/${PERSON}`, "PUT,DELETE"],
    ] as const) {
      const response = await app.request(path, { method });
      expect([path, response.status, response.headers.get("allow"), await response.text()]).toEqual([path, 405, allow, ""]);
    }
  });
});

// Error precedence follows axum's extractor order: State, Actor, Path, Query, then Json or Multipart.
// Each rejection answers immediately. The handler checks permissions and looks things up after extraction.

/// Axum rejects a path parameter that is not a UUID with 400 `bad_request` and names the parameter.
/// The parser's own wording is not pinned.
const badUuid = (name: string): Answer => [400, "bad_request", expect.stringMatching(new RegExp(`\\b${name}\\b`)) as string];
const forbidden = (permission: string): Answer => [403, "forbidden", `missing permission ${permission}`];

describe("extractor order", () => {
  const nobody = Actor.user({ id: newId(), email: "nobody@example.com", roles: [] });
  const id = newId();
  const JSON_TYPE = { "content-type": "application/json" };

  async function ask(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
    const response = await server(nobody).request(path, { method, headers, body });
    const error = ((await response.json()) as { error: { code: string; message: string } }).error;
    return [response.status, error.code, error.message];
  }

  /// `[status, error.code, field]` from a query or body rejection.
  /// `field` is the sole `error.fields` key, or the `path: ` prefix after the extractor's `…: ` prefix.
  /// A body-level rejection uses `null`.
  async function refusal(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<[number, string, string | null]> {
    const response = await server(nobody).request(path, { method, headers, body });
    const error = ((await response.json()) as { error: { code: string; message: string; fields?: Record<string, string> } })
      .error;
    const keys = Object.keys(error.fields ?? {});
    if (keys.length === 1) return [response.status, error.code, keys[0] ?? null];
    const detail = error.message.slice(error.message.indexOf(": ") + 2);
    const field = /^((?:[A-Za-z_]\w*)(?:\.[A-Za-z_]\w*|\[\d+\])*): /.exec(detail)?.[1] ?? null;
    return [response.status, error.code, field];
  }

  test("a_bad_path_comes_before_the_permission_check", async () => {
    for (const [method, path] of [
      ["GET", "/api/v1/people/nope"],
      ["POST", "/api/v1/people/nope/deactivate"],
      ["GET", "/api/v1/people/nope/photo"],
      ["DELETE", "/api/v1/people/nope/photo"],
      ["GET", "/api/v1/people/nope/reports"],
      ["DELETE", "/api/v1/people/departments/nope"],
      ["DELETE", "/api/v1/people/teams/nope"],
      ["GET", "/api/v1/people/teams/nope/members"],
    ] as const) {
      const name = path.includes("/teams/") ? "team_id" : "id";
      expect([method, path, ...(await ask(method, path))]).toEqual([method, path, ...badUuid(name)]);
    }
  });

  test("tuple_paths_reject_the_first_bad_parameter", async () => {
    const both = `/api/v1/people/teams/t1/members/p1`;
    expect(await ask("PUT", both)).toEqual(badUuid("team_id"));
    expect(await ask("DELETE", both)).toEqual(badUuid("team_id"));
    const second = `/api/v1/people/teams/${id}/members/p1`;
    expect(await ask("PUT", second)).toEqual(badUuid("person_id"));
    expect(await ask("PUT", `/api/v1/people/teams/${id}/members/${id}`)).toEqual(forbidden("people:write"));
  });

  test("a_bad_query_comes_before_the_permission_check", async () => {
    expect(await refusal("GET", "/api/v1/people?limit=abc")).toEqual([400, "bad_request", "limit"]);
    expect(await ask("GET", "/api/v1/people")).toEqual(forbidden("people:read"));
    expect(await refusal("POST", "/api/v1/people/x/invite?expires_in_days=abc")).toEqual([
      400,
      "bad_request",
      "expires_in_days",
    ]);
    expect(await ask("POST", "/api/v1/people/x/invite")).toEqual(forbidden("people:write"));
    expect(await refusal("POST", "/api/v1/people/x/invite?days=1")).toEqual([400, "bad_request", "days"]);
    expect(await refusal("GET", "/api/v1/people?active=1&limit=x")).toEqual([400, "bad_request", "active"]);
  });

  test("a_bad_json_body_comes_before_the_permission_check", async () => {
    for (const [method, path] of [
      ["POST", "/api/v1/people"],
      ["PATCH", `/api/v1/people/${id}`],
      ["POST", "/api/v1/people/departments"],
      ["PATCH", `/api/v1/people/departments/${id}`],
      ["POST", "/api/v1/people/teams"],
      ["PATCH", `/api/v1/people/teams/${id}`],
      ["POST", `/api/v1/people/${id}/emails`],
      ["POST", "/api/v1/people/invites/open"],
      ["POST", "/api/v1/people/invites/accept"],
    ] as const) {
      expect([method, path, ...(await ask(method, path, {}, "{}"))]).toEqual([
        method,
        path,
        415,
        "unsupported_media_type",
        "Expected request with `Content-Type: application/json`",
      ]);
      // Not JSON: 400 for the body as a whole.
      expect([method, path, ...(await refusal(method, path, JSON_TYPE, "{"))]).toEqual([method, path, 400, "bad_request", null]);
      // JSON that is not the route's struct: 422 for the body as a whole.
      expect([method, path, ...(await refusal(method, path, JSON_TYPE, "1"))]).toEqual([
        method,
        path,
        422,
        "invalid_body",
        null,
      ]);
    }
    expect(await refusal("POST", "/api/v1/people/departments", JSON_TYPE, '{"name":1}')).toEqual([
      422,
      "invalid_body",
      "name",
    ]);
    expect(await refusal("POST", "/api/v1/people", JSON_TYPE, '{"name":"A","email":"a@b.c","team_ids":null}')).toEqual([
      422,
      "invalid_body",
      "team_ids",
    ]);
    expect(await refusal("PATCH", `/api/v1/people/${id}`, JSON_TYPE, '{"manager_id":"x"}')).toEqual([
      422,
      "invalid_body",
      "manager_id",
    ]);
    expect(await ask("POST", "/api/v1/people/departments", JSON_TYPE, '{"name":"Ops"}')).toEqual(forbidden("people:write"));
    expect(await ask("PATCH", `/api/v1/people/${id}`, JSON_TYPE, '{"manager_id":null}')).toEqual(forbidden("people:write"));
  });

  test("the_path_comes_before_the_body", async () => {
    for (const [method, path] of [
      ["PATCH", "/api/v1/people/nope"],
      ["PATCH", "/api/v1/people/departments/nope"],
      ["POST", "/api/v1/people/nope/photo"],
    ] as const) {
      expect([method, path, ...(await ask(method, path, { "content-type": "text/plain" }, "{"))]).toEqual([
        method,
        path,
        ...badUuid("id"),
      ]);
    }
    expect(await ask("PATCH", "/api/v1/people/teams/nope", { "content-type": "text/plain" }, "{")).toEqual(
      badUuid("team_id"),
    );
  });

  test("the_multipart_boundary_comes_before_the_permission_check", async () => {
    expect(await ask("POST", `/api/v1/people/${id}/photo`, { "content-type": "text/plain" }, "x")).toEqual([
      400,
      "bad_request",
      BOUNDARY_TEXT,
    ]);
    expect(await ask("POST", `/api/v1/people/${id}/photo`, { "content-type": FORM }, filePart() + close)).toEqual(
      forbidden("people:write"),
    );
  });

  test("emails_look_the_person_up_before_the_permission_check", async () => {
    // An id that is a UUID needs no lookup; an email needs the database, which is not set up here.
    const body = '{"email":"a@example.com"}';
    expect(await ask("POST", `/api/v1/people/${id}/emails`, JSON_TYPE, body)).toEqual(forbidden("people:write"));
    expect(await ask("POST", "/api/v1/people/lin@example.com/emails", JSON_TYPE, body)).toEqual(ACCEPTED);
    expect(await ask("DELETE", `/api/v1/people/${id}/emails/a@example.com`)).toEqual(forbidden("people:write"));
    expect(await ask("DELETE", "/api/v1/people/lin@example.com/emails/a@example.com")).toEqual(ACCEPTED);
    expect(await ask("POST", "/api/v1/people/lin@example.com/emails/a@example.com/primary")).toEqual(ACCEPTED);
    // The other routes that take an email check the permission first.
    expect(await ask("GET", "/api/v1/people/lin@example.com/emails")).toEqual(forbidden("people:read"));
    expect(await ask("DELETE", "/api/v1/people/lin@example.com")).toEqual(forbidden("people:admin"));
    expect(await ask("DELETE", "/api/v1/people/lin@example.com/invite")).toEqual(forbidden("people:write"));
  });
});
