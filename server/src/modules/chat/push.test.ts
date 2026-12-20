import { describe, expect, test } from "bun:test";

import { AppState, Config, newId, setupAuthenticator, settings } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { personForChatUser, registerPushToken } from "./push.ts";
import { findAccount, storeAccount } from "./storage.ts";

describe("push", () => {
  test("the_stand_in_token_reaches_zulip_as_the_person", async () => {
    const temp = await TempDb.create();
    if (temp === null) {
      return;
    }

    const seen: [string, [string, string][]][] = [];
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/api/v1/users/me/apns_device_token") {
          return new Response("not found", { status: 404 });
        }
        const auth = request.headers.get("authorization") ?? "";
        const form = [...new URLSearchParams(await request.text()).entries()];
        seen.push([auth, form]);
        return Response.json({ result: "success", msg: "" });
      },
    });
    const config = Config.default();
    config.zulip = { url: `http://127.0.0.1:${mock.port}` };
    const state = AppState.new(config, [spec()], setupAuthenticator);
    try {
      await state.attachDb(await temp.connect());
      const pool = state.db().pool();
      await settings.set(pool, "chat.external_host", "chat.example.test");
      const person = newId();
      await storeAccount(state, person, 41n, "ada@example.com", "zulip-key");

      await registerPushToken(state, person, "00ff", "org.example.inbox");
      const expectedAuth = "Basic YWRhQGV4YW1wbGUuY29tOnp1bGlwLWtleQ==";
      const expectedForm: [string, string][] = [
        ["appid", "org.example.inbox"],
        ["token", "00ff"],
      ];
      expect(seen).toEqual([[expectedAuth, expectedForm]]);
      await expect(registerPushToken(state, newId(), "00ff", "org.example.inbox")).rejects.toThrow();
      expect(await personForChatUser(state, 41n)).toBe(person);
      expect(await personForChatUser(state, 42n)).toBeNull();

      // Beyond the Rust test: an `i64` past 2^53 stays exact (as a number, …993 would be …992).
      const far = newId();
      await storeAccount(state, far, 9_007_199_254_740_993n, "far@example.com", "far-key");
      expect((await findAccount(state, far))?.zulipUserId).toBe(9_007_199_254_740_993n);
      expect(await personForChatUser(state, 9_007_199_254_740_993n)).toBe(far);
      expect(await personForChatUser(state, 9_007_199_254_740_992n)).toBeNull();
      await storeAccount(state, far, 9_223_372_036_854_775_807n, "far@example.com", "far-key");
      expect(await personForChatUser(state, 9_223_372_036_854_775_807n)).toBe(far);
    } finally {
      await state.dbIfAttached()?.close(0);
      await mock.stop(true);
      await temp.drop();
    }
  });
});
