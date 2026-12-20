import { describe, expect, test } from "bun:test";

import { OmzError, parseJson } from "../../core/index.ts";
import { toJson } from "./api.ts";
import { avatarFileName, ensureSuccess, responseValue } from "./zulip.ts";

describe("zulip", () => {
  test("avatar_filenames_match_supported_image_types", () => {
    const cases: [string, string][] = [
      ["image/png", "avatar.png"],
      ["image/jpeg", "avatar.jpg"],
      ["image/gif", "avatar.gif"],
      ["image/webp", "avatar.webp"],
      ["image/avif", "avatar"],
    ];
    for (const [contentType, expected] of cases) {
      expect(avatarFileName(contentType)).toBe(expected);
    }
  });
});

const answer = (text: string, status = 200, contentType = "application/json") =>
  new Response(text, { status, headers: { "content-type": contentType } });

/** The error `ensureSuccess` throws for an answer it refuses. */
function rejected(value: string, status = 200): OmzError {
  try {
    ensureSuccess(status, parseJson(value));
  } catch (error) {
    return error as OmzError;
  }
  throw new Error("accepted");
}

// Beyond the Rust tests: Zulip answers are read as `serde_json::Value` (core parseJson semantics).
describe("zulip answers", () => {
  test("response_value_keeps_serde_value_semantics", async () => {
    const [status, value] = await responseValue(
      answer('{"z":1,"a":1.0,"big":12345678901234567890,"neg":-9223372036854775808,"e":1e3}', 201),
    );
    expect(status).toBe(201);
    expect(Object.keys(value as object)).toEqual(["a", "big", "e", "neg", "z"]);
    expect(toJson(value)).toBe('{"a":1.0,"big":12345678901234567890,"e":1000.0,"neg":-9223372036854775808,"z":1}');
  });

  test("response_value_rejects_what_serde_rejects", async () => {
    for (const text of ["", "{", '"\\ud800"', "1e999", "[".repeat(128) + "]".repeat(128), "{\"a\":1} x"]) {
      const error = await responseValue(answer(text)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OmzError);
      expect((error as OmzError).status()).toBe(500);
    }
    const invalidUtf8 = new Response(new Uint8Array([0x22, 0xff, 0x22]), { headers: { "content-type": "application/json" } });
    expect(((await responseValue(invalidUtf8).catch((e: unknown) => e)) as OmzError).status()).toBe(500);
    const nested = await responseValue(answer("[".repeat(127) + "]".repeat(127)));
    expect(Array.isArray(nested[1])).toBe(true);
  });

  test("response_value_reports_a_starting_zulip", async () => {
    const error = await responseValue(answer("<html>502</html>", 502, "text/html")).catch((e: unknown) => e);
    expect((error as OmzError).code).toBe("chat_starting");
  });

  test("ensure_success_reads_result_and_msg", () => {
    ensureSuccess(200, parseJson('{"result":"success"}'));
    ensureSuccess(204, parseJson("null"));
    expect(rejected('{"result":"error","msg":"nope"}').message).toBe("nope");
    expect(rejected('{"result":"error"}').message).toBe("Zulip rejected the request");
    expect(rejected('{"result":"success","msg":1}', 400).message).toBe("Zulip rejected the request");
    expect(rejected('{"msg":"bad"}', 400).code).toBe("chat_upstream_rejected");
  });
});
