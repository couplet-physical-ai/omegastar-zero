import { describe, expect, test } from "bun:test";

import { type OmzError, parseJson } from "../../core/index.ts";
import { moduleApp, testState } from "../../core/testing.ts";
import { router as serverRouter } from "../../server/router.ts";
import { spec } from "./index.ts";
import {
  apiPath,
  isJsonContentType,
  jsonObjectToForm,
  messageFields,
  permissionFor,
  prepareProxyBody,
  proxiedMediaPath,
  proxiedPath,
  rewriteMediaLocation,
} from "./routes.ts";
import { isHopHeader } from "./api.ts";

function fails(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch (error) {
    return (error as OmzError).body().error.code === "invalid_chat_path";
  }
}

function form(value: unknown): Map<string, string> | null {
  const fields = jsonObjectToForm(value);
  return fields === null ? null : new Map(fields);
}

describe("routes", () => {
  test("chat_paths_map_to_zulip_api_paths", () => {
    expect(apiPath("/messages")).toBe("/api/v1/messages");
    expect(apiPath("/api/v1/events")).toBe("/api/v1/events");
    expect(proxiedPath("/api/v1/chat/messages", "/api/v1/chat/", "/api/v1/")).toBe("/api/v1/messages");
    expect(proxiedMediaPath("/chat/user_uploads/a/b.png")).toBe("/user_uploads/a/b.png");
    expect(fails(() => apiPath("/../users"))).toBe(true);
    expect(fails(() => proxiedPath("/api/v1/chat/", "/api/v1/chat/", "/api/v1/"))).toBe(true);
  });

  test("json_object_values_convert_to_zulip_form_values", () => {
    const cases: [string, string, string][] = [
      ['{"to": "newest"}', "to", "newest"],
      ['{"num": 10}', "num", "10"],
      ['{"is_private": true}', "is_private", "true"],
      ['{"to": [1, 2]}', "to", "[1,2]"],
      ['{"metadata": {"name": "chat", "id": 4}}', "metadata", '{"id":4,"name":"chat"}'],
      ['{"value": null}', "value", "null"],
    ];
    for (const [body, key, expected] of cases) {
      expect(form(parseJson(body))?.get(key)).toBe(expected);
    }
  });

  test("non_object_json_is_not_converted_to_form_fields", () => {
    expect(jsonObjectToForm(parseJson("[1, 2]"))).toBeNull();
    expect(jsonObjectToForm(parseJson('"hello"'))).toBeNull();
  });

  test("direct_and_channel_messages_map_to_zulip_fields", () => {
    const direct = new Map(messageFields({ to: { type: "user", user_id: 27n }, topic: null, content: "direct body" }));
    expect(direct.get("type")).toBe("direct");
    expect(direct.get("to")).toBe("[27]");
    expect(direct.get("content")).toBe("direct body");
    expect(direct.has("topic")).toBe(false);

    const channel = new Map(
      messageFields({ to: { type: "channel", name: "general" }, topic: "Updates", content: "channel body" }),
    );
    expect(channel.get("type")).toBe("stream");
    expect(channel.get("to")).toBe("general");
    expect(channel.get("topic")).toBe("Updates");
    expect(channel.get("content")).toBe("channel body");
  });

  test("hop_by_hop_headers_are_identified", () => {
    const cases: [string, boolean][] = [
      ["connection", true],
      ["keep-alive", true],
      ["proxy-authenticate", true],
      ["proxy-authorization", true],
      ["te", true],
      ["trailer", true],
      ["transfer-encoding", true],
      ["upgrade", true],
      ["content-type", false],
    ];
    for (const [name, expected] of cases) {
      expect(isHopHeader(name)).toBe(expected);
    }
  });

  test("chat_openapi_exposes_all_supported_operations", () => {
    const document = JSON.stringify(spec().openapi());
    for (const operation of [
      "chat.info",
      "chat.request",
      "chat.send",
      "chat.messages",
      "chat.channels",
      "chat.channels_archived",
      "chat.channel_archive",
      "chat.channel_unarchive",
    ]) {
      expect(document).toContain(operation);
    }
  });

  test("json_content_type_accepts_parameters_but_not_other_media_types", () => {
    for (const value of ["application/json", "application/json; charset=utf-8"]) {
      expect(isJsonContentType(value)).toBe(true);
    }
    for (const value of ["application/jsonp", "text/json", "text/plain"]) {
      expect(isJsonContentType(value)).toBe(false);
    }
    expect(isJsonContentType(null)).toBe(false);
  });

  test("json_proxy_body_replaces_content_headers_with_form_fields", async () => {
    const headers = new Headers({ "content-type": "application/json", "content-length": "27" });
    const request = new Request("http://localhost/", { method: "POST", body: '{"to":[1,2],"anchor":"newest"}' });
    const prepared = await prepareProxyBody(headers, request);
    if (prepared.kind !== "form") throw new Error("JSON object was not converted to a form");
    const fields = new Map(prepared.fields);
    expect(fields.get("to")).toBe("[1,2]");
    expect(fields.get("anchor")).toBe("newest");
    expect(headers.has("content-type")).toBe(false);
    expect(headers.has("content-length")).toBe(false);
  });

  test("form_and_multipart_bodies_are_passed_through_unchanged", async () => {
    for (const contentType of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=chat-test"]) {
      const headers = new Headers({ "content-type": contentType, "content-length": "12" });
      const request = new Request("http://localhost/", { method: "POST", body: "raw payload" });
      const prepared = await prepareProxyBody(headers, request);
      if (prepared.kind !== "stream") throw new Error("non-JSON body was not streamed");
      const bytes = await new Response(prepared.body).text();
      expect(bytes).toBe("raw payload");
      expect(headers.get("content-type")).toBe(contentType);
      expect(headers.get("content-length")).toBe("12");
    }
  });

  test("permissions_follow_http_method", () => {
    expect(permissionFor("GET")).toBe("chat:read");
    expect(permissionFor("HEAD")).toBe("chat:read");
    expect(permissionFor("POST")).toBe("chat:write");
    expect(permissionFor("DELETE")).toBe("chat:write");
  });

  test("redirects_keep_only_the_local_chat_media_prefix", () => {
    expect(rewriteMediaLocation("https://chat.example.test:7444/user_avatars/1/a.png")).toBe("/chat/user_avatars/1/a.png");
    expect(rewriteMediaLocation("https://elsewhere.example.test/login")).toBeNull();
  });

  // Every OpenAPI operation has a route, including for anonymous callers.
  // Other methods receive 405 with `Allow`. An empty catch-all path receives 404.
  test("every_openapi_operation_has_a_route", async () => {
    const app = moduleApp(testState([spec()]));
    const server = serverRouter(testState([spec()]));
    const document = spec().openapi() as { paths: Record<string, Record<string, unknown>> };
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const method of Object.keys(methods)) {
        const response = await app.request(path.replace("{id}", "7"), { method: method.toUpperCase() });
        expect([404, 405]).not.toContain(response.status);
      }
    }
    const wrong = await server.request("/api/v1/chat-channels/archived", { method: "DELETE" });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET,HEAD");
    const deleteOnly = await server.request("/api/v1/chat-channels/7", { method: "GET" });
    expect(deleteOnly.status).toBe(405);
    expect(deleteOnly.headers.get("allow")).toBe("DELETE");
    const postOnly = await server.request("/api/v1/chat-send", { method: "GET" });
    expect(postOnly.status).toBe(405);
    expect(postOnly.headers.get("allow")).toBe("POST");
    const media = await server.request("/chat/user_avatars/1/a.png", { method: "PUT" });
    expect(media.status).toBe(405);
    expect(media.headers.get("allow")).toBe("GET,HEAD");
    expect(await media.text()).toBe("");
    const empty = await server.request("/api/v1/chat/", { method: "GET" });
    expect(empty.status).toBe(404);
  });
});

/** A successful Zulip answer. */
function ok(value: object): Response {
  return Response.json({ result: "success", msg: "", ...value });
}

// These route tests exercise the handlers against a mock Zulip.
// They cover route-specific behavior from `crates/omz-chat/src/tests.rs`; chat.test.ts ports its broader tests.
describe("routes against a mock zulip", () => {
  test("chat_routes_round_trip_against_a_mock_zulip", async () => {
    const { TempDb } = await import("../../core/testing.ts");
    const { Actor, AppState, Config, newId, settings } = await import("../../core/index.ts");
    const { storeAccount } = await import("./storage.ts");
    const temp = await TempDb.create();
    if (temp === null) return;
    const seen: { method: string; path: string; query: string; headers: Headers; body: string }[] = [];
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        seen.push({ method: request.method, path: url.pathname, query: url.search, headers: request.headers, body });
        switch (url.pathname) {
          case "/api/v1/server_settings":
            return ok({ realm_name: "Mock Realm" });
          case "/api/v1/messages":
            return request.method === "POST" ? ok({ id: 1 }) : ok({ messages: [{ content: "hi" }] });
          case "/api/v1/user_settings":
            try {
              return ok({ received: JSON.parse(body) });
            } catch {
              return Response.json({ result: "error", msg: "not JSON" }, { status: 400 });
            }
          case "/api/v1/fail":
            return ok({ result: "error", msg: "mock failure" });
          case "/api/v1/streams":
            return ok({ streams: [{ name: "general", stream_id: 1 }] });
          case "/api/v1/redirect":
            return new Response(null, {
              status: 200,
              headers: { location: "https://chat.example.test:7444/user_avatars/mock/avatar.png" },
            });
          case "/api/v1/booting":
            return new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
          case "/api/v1/events":
            return ok({ events: [] });
          case "/api/v1/hop":
            return new Response(null, { status: 307, headers: { location: "/api/v1/streams" } });
          case "/user_uploads/redirect":
            return new Response(null, {
              status: 200,
              headers: { location: "https://chat.example.test:7444/user_uploads/renamed.png" },
            });
          case "/user_avatars/mock/avatar.png":
            return new Response("mock image", { headers: { "content-type": "image/png", "set-cookie": "a=1" } });
          default:
            return new Response("not found", { status: 404 });
        }
      },
    });
    const config = Config.default();
    config.zulip = { url: `http://127.0.0.1:${mock.port}` };
    const person = newId();
    const actor = Actor.user({ id: person, email: "ada@example.com", roles: ["chat:read", "chat:write"] });
    const state = AppState.new(config, [spec()], () => Promise.resolve(actor));
    try {
      await state.attachDb(await temp.connect());
      await settings.set(state.db().pool(), "chat.external_host", "chat.example.test:7444");
      await storeAccount(state, person, 27n, "ada@example.com", "zulip-key");
      const app = moduleApp(state);
      const json = (path: string, body: unknown) =>
        app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

      const info = await app.request("/api/v1/chat-info");
      expect(await info.text()).toBe('{"zulip_user_id":27,"realm_name":"Mock Realm","email":"ada@example.com"}');
      expect(info.headers.get("content-type")).toBe("application/json");

      const send = await json("/api/v1/chat-send", { to: { type: "user", user_id: 31 }, content: "direct" });
      expect(send.status).toBe(200);
      expect(await send.text()).toBe('{"status":200,"body":{"id":1,"msg":"","result":"success"}}');
      const sent = seen.at(-1);
      expect(sent?.body).toBe("content=direct&to=%5B31%5D&type=direct");
      expect(sent?.headers.get("host")).toBe("chat.example.test:7444");
      expect(sent?.headers.get("authorization")).toBe("Basic YWRhQGV4YW1wbGUuY29tOnp1bGlwLWtleQ==");
      expect(sent?.headers.get("user-agent")).toStartWith("omegastar-zero/");

      const float = await json("/api/v1/chat-send", { to: { type: "user", user_id: 31.5 }, content: "x" });
      expect(float.status).toBe(422);

      // Beyond the Rust test: `i64` ids past 2^53 stay exact on the way to Zulip and in `chat.info`.
      const far = await app.request("/api/v1/chat-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"to":{"type":"user","user_id":9007199254740993},"content":"far"}',
      });
      expect(far.status).toBe(200);
      expect(seen.at(-1)?.body).toBe("content=far&to=%5B9007199254740993%5D&type=direct");
      await storeAccount(state, person, 9_223_372_036_854_775_807n, "ada@example.com", "zulip-key");
      const farInfo = await app.request("/api/v1/chat-info");
      expect(await farInfo.text()).toBe(
        '{"zulip_user_id":9223372036854775807,"realm_name":"Mock Realm","email":"ada@example.com"}',
      );
      await storeAccount(state, person, 27n, "ada@example.com", "zulip-key");

      const proxied = await app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "session=x" },
        body: '{"type":"direct","to":[31],"content":"proxy","n":1.0}',
      });
      expect(proxied.status).toBe(200);
      expect(seen.at(-1)?.body).toBe("content=proxy&n=1.0&to=%5B31%5D&type=direct");
      expect(seen.at(-1)?.headers.get("cookie")).toBeNull();

      const object = await json("/api/v1/chat-request", { method: "POST", path: "/messages", body: { to: [31], content: "m" } });
      expect(object.status).toBe(200);
      expect(seen.at(-1)?.body).toBe("content=m&to=%5B31%5D");
      const plain = await json("/api/v1/chat-request", { method: "POST", path: "/user_settings", body: "unchanged" });
      expect(await plain.json()).toEqual({ status: 200, body: { msg: "", received: "unchanged", result: "success" } });
      expect(seen.at(-1)?.headers.get("content-type")).toBe("application/json");

      const failed = await json("/api/v1/chat-request", { method: "GET", path: "/fail" });
      expect(failed.status).toBe(502);
      expect(((await failed.json()) as { error: { code: string } }).error.code).toBe("chat_upstream_rejected");
      const badMethod = await json("/api/v1/chat-request", { method: "G T", path: "/fail" });
      expect(((await badMethod.json()) as { error: { code: string } }).error.code).toBe("invalid_chat_method");

      const channelsList = await app.request("/api/v1/chat-channels");
      expect(await channelsList.text()).toBe(
        '{"status":200,"body":{"msg":"","result":"success","streams":[{"name":"general","stream_id":1}]}}',
      );

      const messages = await json("/api/v1/chat-messages", { narrow: "[]", anchor: "newest", num: 10 });
      expect(await messages.text()).toBe(
        '{"status":200,"body":{"messages":[{"content":"hi"}],"msg":"","result":"success"}}',
      );
      expect(seen.at(-1)?.query).toBe("?narrow=%5B%5D&anchor=newest&num_before=10&num_after=0");

      const raw = await app.request("/api/v1/chat/messages?anchor=newest&narrow=%5B%5D");
      expect(raw.status).toBe(200);
      expect(seen.at(-1)?.query).toBe("?anchor=newest&narrow=%5B%5D");

      const redirect = await app.request("/api/v1/chat/redirect");
      expect(redirect.headers.get("location")).toBe("https://chat.example.test:7444/user_avatars/mock/avatar.png");

      const booting = await app.request("/api/v1/chat/booting");
      expect(booting.status).toBe(503);
      expect(booting.headers.get("retry-after")).toBe("5");
      expect(((await booting.json()) as { error: { code: string } }).error.code).toBe("chat_starting");

      expect((await app.request("/api/v1/chat/events?foo=bar")).status).toBe(200);
      expect(seen.at(-1)?.query).toBe("?foo=bar");

      // A GET with a streamed body does not follow a 307, as reqwest could not send the body again.
      const hop = await app.request("/api/v1/chat/hop");
      expect(hop.status).toBe(307);
      // A JSON body (buffered bytes) does follow it.
      const followed = await app.request("/api/v1/chat/hop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[1]",
      });
      expect(followed.status).toBe(200);
      expect(seen.at(-1)?.path).toBe("/api/v1/streams");
      expect(seen.at(-1)?.headers.get("referer")).toBe(`http://127.0.0.1:${mock.port}/api/v1/hop`);

      const boundary = "chat-test-boundary";
      const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\npng\r\n--${boundary}--\r\n`;
      const upload = await app.request("/api/v1/chat/user_settings", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body: multipart,
      });
      expect(upload.status).toBe(400);
      expect(seen.at(-1)?.body).toBe(multipart);

      const media = await app.request("/chat/user_avatars/mock/avatar.png");
      expect(media.status).toBe(200);
      expect(await media.text()).toBe("mock image");
      expect(media.headers.get("set-cookie")).toBe("a=1");
      const renamed = await app.request("/chat/user_uploads/redirect");
      expect(renamed.headers.get("location")).toBe("/chat/user_uploads/renamed.png");
      const wrongMethod = await serverRouter(state).request("/chat/user_uploads/x", { method: "POST" });
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.headers.get("allow")).toBe("GET,HEAD");
    } finally {
      await state.dbIfAttached()?.close(0);
      await mock.stop(true);
      await temp.drop();
    }
  });
});
