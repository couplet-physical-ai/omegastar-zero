import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { deserializeJson, deserializeJsonText, serde, SerdeError, uuidFromU128 } from "../../../core/index.ts";

import { nullable, serdeUuid } from "./index.ts";

// `struct Patch { #[serde(default, deserialize_with = "nullable")] parent: Option<Option<Uuid>> }`
const Patch = serde(z.object({ parent: nullable }), { name: "Patch" });

/** `err <kind>` of the serde error `run` throws. */
function serdeText(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
  throw new Error("parsed");
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("db", () => {
  test("nullable fields tell omitted from null", () => {
    const id = uuidFromU128(7n);
    const cases: [string, string | null | undefined][] = [
      ["{}", undefined],
      ['{"parent":null}', null],
      [`{"parent":"${id}"}`, id],
    ];
    for (const [json, want] of cases) {
      const got = deserializeJsonText(json, Patch);
      expect(got.parent, json).toBe(want);
    }
    expect(() => deserializeJsonText('{"parent":"x"}', Patch)).toThrow(SerdeError);
  });

  // TS only: serde_json reads a `Uuid` with `deserialize_str` (uuid 1.29), so only strings pass.
  test("a uuid field takes every string form and refuses every other json type", () => {
    const Body = serde(z.object({ id: serdeUuid() }), { name: "Body" });
    const id = uuidFromU128(7n);
    for (const raw of [id, id.toUpperCase(), id.replaceAll("-", ""), `{${id}}`, `urn:uuid:${id}`]) {
      expect([raw, deserializeJson(bytes(JSON.stringify({ id: raw })), Body).id]).toEqual([raw, id]);
    }
    const refused = [
      '{"id":[0,7]}',
      '{"id":null}',
      '{"id":7}',
      '{"id":1.5}',
      '{"id":1.0}',
      '{"id":true}',
      '{"id":{"a":1}}',
      "{}",
      '{"id":"x"}',
    ];
    for (const json of refused) expect(serdeText(() => deserializeJson(bytes(json), Body)), json).toBe("err data");
    const Optional = serde(z.object({ id: serdeUuid().nullish() }), { name: "Body" });
    expect(deserializeJson(bytes("{}"), Optional).id).toBeUndefined();
    expect(deserializeJson(bytes('{"id":null}'), Optional).id).toBeUndefined();
    expect(deserializeJson(bytes(`{"id":"${id.toUpperCase()}"}`), Optional).id).toBe(id);
  });
});
