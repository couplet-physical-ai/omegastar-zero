// The request structs of v0.2.5 and channels.rs as axum read them: serde's optionality
// (an `Option` field may be missing or null, every other field is required), integer types, and `Path<i64>`.
// Every case is one the Rust server (axum 0.8.9, serde_json 1.0.157, serde_path_to_error 0.1.20) refused or took;
// a refusal is compared by status, error code and `error.fields` keys. Its message follows the parsing library,
// so it is not compared.

import { describe, expect, test } from "bun:test";

import type { z } from "zod";

import { Actor, deserializeJson, newId, SerdeError } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { ChatSend } from "./routes.ts";

const ROLES = ["chat:read", "chat:write", "chat:admin"];

function app(): ReturnType<typeof moduleApp> {
  const actor = Actor.user({ id: newId(), email: "ada@example.com", roles: ROLES });
  // No database: a request that gets past its extractors stops at the chat account with 503 `not_ready`.
  return moduleApp(testState([spec()], { authenticator: fixedAuthenticator(actor) }));
}

interface Answer {
  status: number;
  code: string;
  /** The sorted keys of `error.fields`: the form fields the app shows the error on. */
  fields: string[];
}

async function answer(response: Response): Promise<Answer> {
  const body = (await response.json()) as { error: { code: string; fields?: Record<string, string> } };
  return { status: response.status, code: body.error.code, fields: Object.keys(body.error.fields ?? {}).toSorted() };
}

async function post(path: string, body: string): Promise<Answer> {
  return answer(
    await app().request(path, { method: "POST", headers: { "content-type": "application/json" }, body }),
  );
}

/** The kind and serde_path_to_error path of the error serde reports for `body` read as `schema`. */
function firstError(body: string, schema: z.ZodType): { kind: string; path: string } | undefined {
  try {
    deserializeJson(new TextEncoder().encode(body), schema);
  } catch (error) {
    if (error instanceof SerdeError) return { kind: error.kind, path: error.path };
    throw error;
  }
  return undefined;
}

/** Axum's `JsonRejection` for a body serde refused: 422 `invalid_body`, no field keys. */
const REJECTED: Answer = { status: 422, code: "invalid_body", fields: [] };

/** Axum's `PathRejection` for an id `i64::from_str` refused: 400 `bad_request`, no field keys. */
const BAD_PATH: Answer = { status: 400, code: "bad_request", fields: [] };

/** Past the extractors: the handler ran and found no database. */
const EXTRACTED = { status: 503, code: "not_ready" };

describe("ChatRequest (chat.request)", () => {
  const path = "/api/v1/chat-request";

  test("chat_request_requires_method", async () => {
    expect(await post(path, '{"path":"/x"}')).toEqual(REJECTED);
  });

  test("chat_request_requires_path", async () => {
    expect(await post(path, '{"method":"GET"}')).toEqual(REJECTED);
  });

  test("chat_request_refuses_a_null_method", async () => {
    expect(await post(path, '{"method":null,"path":"/x"}')).toEqual(REJECTED);
  });

  test("chat_request_takes_null_or_missing_query_and_body", async () => {
    expect(await post(path, '{"method":"GET","path":"/x","query":null,"body":null}')).toMatchObject(EXTRACTED);
    expect(await post(path, '{"method":"GET","path":"/x"}')).toMatchObject(EXTRACTED);
  });
});

describe("ChatSend (chat.send)", () => {
  const path = "/api/v1/chat-send";

  test("chat_send_requires_to", async () => {
    expect(await post(path, '{"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_requires_content", async () => {
    expect(await post(path, '{"to":{"type":"channel","name":"g"}}')).toEqual(REJECTED);
  });

  test("chat_send_target_requires_its_tag", async () => {
    expect(await post(path, '{"to":{"name":"x"},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_target_refuses_an_unknown_variant", async () => {
    expect(await post(path, '{"to":{"type":"bot"},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_user_target_requires_user_id", async () => {
    expect(await post(path, '{"to":{"type":"user"},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_user_id_refuses_a_fraction", async () => {
    expect(await post(path, '{"to":{"type":"user","user_id":31.5},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_user_id_refuses_a_whole_float", async () => {
    expect(await post(path, '{"to":{"type":"user","user_id":31.0},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_user_id_refuses_an_integer_beyond_i64", async () => {
    expect(await post(path, '{"to":{"type":"user","user_id":9223372036854775808},"content":"x"}')).toEqual(REJECTED);
  });

  test("chat_send_reports_the_first_error_in_document_order", async () => {
    // v0.2.5 answered `content: invalid type: integer `5`, expected a string at line 1 column 12`: the first bad
    // member in the document, not the first field of the struct. Its path is serde_path_to_error's. The wording
    // after the path is serde's and is not compared. An error inside the tagged `to` is reported at `to`,
    // where serde buffered the enum's content.
    const cases: [string, string][] = [
      ['{"content":5,"to":{"type":"user","user_id":1.5}}', "content"],
      ['{"to":{"type":"user","user_id":1.5},"content":5}', "to"],
    ];
    for (const [body, first] of cases) {
      expect(await post(path, body)).toEqual(REJECTED);
      expect(firstError(body, ChatSend)).toEqual({ kind: "data", path: first });
    }
  });

  test("chat_send_takes_a_null_or_missing_topic", async () => {
    expect(await post(path, '{"to":{"type":"channel","name":"g"},"topic":null,"content":"x"}')).toMatchObject(EXTRACTED);
    expect(await post(path, '{"to":{"type":"channel","name":"g"},"content":"x"}')).toMatchObject(EXTRACTED);
  });

  test("chat_send_user_id_takes_any_i64", async () => {
    for (const id of ["31", "-9223372036854775808", "9223372036854775807"]) {
      expect(await post(path, `{"to":{"type":"user","user_id":${id}},"content":"x"}`)).toMatchObject(EXTRACTED);
    }
  });
});

describe("ChatMessages (chat.messages)", () => {
  const path = "/api/v1/chat-messages";

  test("chat_messages_requires_num", async () => {
    expect(await post(path, '{"narrow":"[]","anchor":"newest"}')).toEqual(REJECTED);
  });

  test("chat_messages_requires_anchor", async () => {
    expect(await post(path, '{"narrow":"[]","num":3}')).toEqual(REJECTED);
  });

  test("chat_messages_refuses_a_null_narrow", async () => {
    expect(await post(path, '{"narrow":null,"anchor":"newest","num":3}')).toEqual(REJECTED);
  });

  test("chat_messages_num_refuses_a_whole_float", async () => {
    expect(await post(path, '{"narrow":"[]","anchor":"newest","num":27.0}')).toEqual(REJECTED);
  });

  test("chat_messages_num_refuses_an_exponent", async () => {
    expect(await post(path, '{"narrow":"[]","anchor":"newest","num":1e21}')).toEqual(REJECTED);
  });

  test("chat_messages_num_refuses_an_integer_beyond_u32", async () => {
    expect(await post(path, '{"narrow":"[]","anchor":"newest","num":4294967296}')).toEqual(REJECTED);
  });

  test("chat_messages_ignores_unknown_fields", async () => {
    expect(await post(path, '{"narrow":"[]","anchor":"newest","num":3,"extra":1}')).toMatchObject(EXTRACTED);
  });
});

const suffix = (method: string): string => (method === "POST" ? "/unarchive" : "");

describe("Path<i64> (chat.channel_archive, chat.channel_unarchive)", () => {
  const cases: [string, string][] = [
    ["DELETE", "/api/v1/chat-channels/"],
    ["POST", "/api/v1/chat-channels/"],
  ];

  test("channel_ids_refuse_what_i64_from_str_refuses", async () => {
    for (const [method, prefix] of cases) {
      for (const id of ["abc", "9223372036854775808", "1.0", "%2B%2B7"]) {
        expect(await answer(await app().request(`${prefix}${id}${suffix(method)}`, { method })), id).toEqual(BAD_PATH);
      }
    }
  });

  test("channel_ids_take_a_sign_and_a_percent_escape", async () => {
    for (const [method, prefix] of cases) {
      for (const id of ["7", "%2B7", "-7", "9223372036854775807"]) {
        // Past `Path`: the owner account needs the database.
        expect(await answer(await app().request(`${prefix}${id}${suffix(method)}`, { method }))).toMatchObject(EXTRACTED);
      }
    }
  });
});

const as = (caller: Actor) => moduleApp(testState([spec()], { authenticator: fixedAuthenticator(caller) }));

// Axum extracts State, Actor, and Path or Json in argument order. The Actor extractor never rejects.
// Invalid paths and bodies answer before the handler checks permissions or looks up the account.
describe("error precedence", () => {
  const callers: [string, Actor][] = [
    ["anonymous", Actor.anonymous()],
    ["without chat roles", Actor.user({ id: newId(), email: "bob@example.com", roles: [] })],
  ];

  test("a_bad_body_answers_before_the_permission_check", async () => {
    for (const [, actor] of callers) {
      for (const path of ["/api/v1/chat-request", "/api/v1/chat-send", "/api/v1/chat-messages"]) {
        const missing = await as(actor).request(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        expect(await answer(missing)).toMatchObject({ status: 422, code: "invalid_body" });
        const syntax = await as(actor).request(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        });
        expect(await answer(syntax)).toMatchObject({ status: 400, code: "bad_request" });
        const media = await as(actor).request(path, { method: "POST", body: "{}" });
        expect(await answer(media)).toEqual({ status: 415, code: "unsupported_media_type", fields: [] });
      }
    }
  });

  test("an_invalid_chat_method_answers_before_the_permission_check", async () => {
    for (const [, actor] of callers) {
      const response = await as(actor).request("/api/v1/chat-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"method":"G T","path":"/x"}',
      });
      expect(await answer(response)).toMatchObject({ status: 400, code: "invalid_chat_method" });
    }
  });

  test("a_bad_channel_id_answers_before_the_permission_check", async () => {
    for (const [, actor] of callers) {
      for (const [method, uri] of [
        ["DELETE", "/api/v1/chat-channels/x"],
        ["POST", "/api/v1/chat-channels/x/unarchive"],
      ] as const) {
        expect(await answer(await as(actor).request(uri, { method }))).toEqual(BAD_PATH);
      }
    }
  });

  test("a_good_request_then_meets_the_permission_check", async () => {
    const [[, anonymous], [, member]] = callers as [[string, Actor], [string, Actor]];
    const send = (actor: Actor) =>
      as(actor).request("/api/v1/chat-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"to":{"type":"channel","name":"g"},"content":"x"}',
      });
    expect((await send(anonymous)).status).toBe(401);
    expect((await send(member)).status).toBe(403);
    expect((await as(member).request("/api/v1/chat-channels/7", { method: "DELETE" })).status).toBe(403);
  });
});
