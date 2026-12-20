// Core's `parseJson` reads Zulip answers and stored settings with serde_json's number kinds.
// Serde rejects `1.0` where an integer or string is required and preserves large integers exactly.
// Core represents these numbers as `F64` instances or raw JSON, not plain JavaScript numbers.
// Request body cases are in request-serde.test.ts.

import { expect, test } from "bun:test";

import { jsonText, OmzError, parseJson, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { externalHost } from "./api.ts";
import { listedChannels } from "./channels.ts";
import { spec } from "./index.ts";
import { getText } from "./storage.ts";

const BIG = "12345678901234567890";
const I64_BIG = "9223372036854775807";

function code(run: () => unknown): string {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof OmzError ? `${error.status()} ${error.body().error.code}` : String(error);
  }
}

function listed(text: string): unknown {
  return listedChannels(parseJson(text));
}

function one(id: string): string {
  return `{"streams":[{"stream_id":${id},"name":"ops","is_archived":true}]}`;
}

async function failed(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return error instanceof OmzError ? `${error.status()} ${error.body().error.code}` : String(error);
  }
}

test("archived_channel_ids_are_i64_as_serde_reads_them", () => {
  // Core's serde layer reads the flattened `channel` last, as serde does; the order is internal, never on the wire.
  expect(jsonText(listed(one("7")))).toBe(
    '[{"is_archived":true,"channel":{"stream_id":7,"name":"ops","description":"","invite_only":false}}]',
  );
  expect(jsonText(listed(one(I64_BIG)))).toContain(`"stream_id":${I64_BIG}`);
  expect(code(() => listed(one("7.0")))).toBe("500 internal_error");
  expect(code(() => listed(one("1e21")))).toBe("500 internal_error");
  expect(code(() => listed(one(BIG)))).toBe("500 internal_error");
  // A number where serde wanted a struct is no map, though core holds `1.0` as a JS object.
  expect(code(() => listed('{"streams":[1.0]}'))).toBe("500 internal_error");
  expect(code(() => listed("1.0"))).toBe("500 internal_error");
});

test(
  "a_stored_float_where_a_string_belongs_is_an_internal_error",
  async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()]);
    try {
      await state.attachDb(await temp.connect());
      await state.db().sql.unsafe("INSERT INTO omz.settings (key, value) VALUES ('chat.external_host', '1.0'::jsonb)");
      await state.db().sql.unsafe(`INSERT INTO omz.settings (key, value) VALUES ('chat.realm', '${BIG}'::jsonb)`);
      expect(await failed(() => externalHost(state))).toBe("500 internal_error");
      expect(await failed(() => getText(state, "chat.realm"))).toBe("500 internal_error");
      await settings.set(state.db().sql, "chat.external_host", "chat.example.com");
      expect(await externalHost(state)).toBe("chat.example.com");
    } finally {
      await state.db().close();
      await temp.drop();
    }
  },
  60_000,
);
