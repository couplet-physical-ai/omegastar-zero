import { expect, test } from "bun:test";

import { Config, setState, setupAuthenticator, uuidFromU128 } from "../../core/index.ts";
import { AppState } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec as chatSpec } from "../chat/index.ts";
import { follow, followed, token } from "./chat.ts";
import { spec, stop } from "./index.ts";

/**
 * Builds a fresh database with this module's and chat's tables plus `omz.people`. Chat is disabled.
 * Returns `null` without `OMZ_TEST_DATABASE_URL`.
 */
async function fixture(): Promise<{ state: AppState; drop: () => Promise<void> } | null> {
  const temp = await TempDb.create();
  if (temp === null) {
    return null;
  }
  const state = testState([spec(), chatSpec()]);
  await state.attachDb(await temp.connect());
  await state
    .db()
    .sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)");
  await setState(state, "chat", "disabled");
  return {
    state,
    drop: async () => {
      await stop(state);
      await state.db().close();
      await temp.drop();
    },
  };
}

test("nobody_is_followed_while_chat_is_off", () => {
  const state = AppState.new(Config.default(), [spec()], setupAuthenticator);
  const person = crypto.randomUUID();
  follow(state, person);
  expect(followed().has(person)).toBe(false);
});

test("a_failed_registration_is_tried_again_later", async () => {
  const fx = await fixture();
  if (fx === null) {
    return;
  }
  await setState(fx.state, "chat", "enabled");
  const person = Bun.randomUUIDv7();
  follow(fx.state, person);
  expect(followed().has(person)).toBe(true); // marked before Zulip answers
  for (let i = 0; i < 50; i++) {
    if (!followed().has(person)) {
      break;
    }
    await Bun.sleep(50);
  }
  expect(followed().has(person)).toBe(false); // without a chat account the next call tries again
  await fx.drop();
});

test("the_stand_in_token_is_the_person_id_in_hex", () => {
  const person = uuidFromU128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdefn);
  expect(token(person)).toBe("0123456789abcdef0123456789abcdef");
});
