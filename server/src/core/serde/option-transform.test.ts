import { expect, test } from "bun:test";
import { z } from "zod";
import { datetime, deserializeJsonText, SerdeError, serde } from "./index.ts";
const parse = (t: string) => { if (t === "bad") throw new Error("bad text"); return `p:${t}`; };
test("transforms inside an Option run only on present values", () => {
  const S = z.object({ a: z.string().transform(parse).nullish(), b: datetime().nullish(), c: serde(z.string().transform(parse).nullish(), { doubleOption: true }) });
  expect(deserializeJsonText('{"a":null,"b":null,"c":null}', S)).toEqual({ a: undefined, b: undefined, c: null });
  expect(deserializeJsonText('{"a":"x","b":"2026-01-01T00:00:00Z"}', S)).toEqual({ a: "p:x", b: "2026-01-01T00:00:00Z", c: undefined });
  const outer = z.object({ a: z.string().nullish().transform((v) => v ?? "none") });
  expect(deserializeJsonText('{"a":null}', outer)).toEqual({ a: "none" });
});

// The four meet cases (v03-collab): `Option<DateTime<Utc>>` written as a datetime string with a parsing
// transform, `.nullable().optional()`, plain and with `doubleOption` (RoomUpdate).
const meetDateTime = z
  .string()
  .meta({ serde: { type: "datetime" } })
  .transform((text, ctx) => {
    if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) {
      ctx.addIssue({ code: "custom", message: "not a datetime" });
      return z.NEVER;
    }
    return text;
  });
const RoomCreate = serde(
  z.object({ title: z.string(), starts_at: meetDateTime.nullable().optional(), ends_at: meetDateTime.nullable().optional() }),
  { name: "RoomCreate" },
);
const RoomUpdate = serde(
  z
    .object({
      title: z.string().nullable().optional(),
      starts_at: meetDateTime.nullable().optional().meta({ serde: { doubleOption: true } }),
      ends_at: meetDateTime.nullable().optional().meta({ serde: { doubleOption: true } }),
    })
    .strict(),
  { name: "RoomUpdate" },
);

test("meet: null and missing Option<DateTime> fields are None on create", () => {
  expect(deserializeJsonText('{"title":"x","starts_at":null,"ends_at":null}', RoomCreate)).toEqual({
    title: "x",
    starts_at: undefined,
    ends_at: undefined,
  });
  expect(deserializeJsonText('{"title":"x"}', RoomCreate)).toEqual({ title: "x", starts_at: undefined, ends_at: undefined });
});

test("meet: a present datetime still runs its transform", () => {
  expect(deserializeJsonText('{"title":"x","starts_at":"2026-12-19T10:00:00Z"}', RoomCreate).starts_at).toBe(
    "2026-12-19T10:00:00Z",
  );
  let refused: unknown;
  try {
    deserializeJsonText('{"title":"x","starts_at":"nope"}', RoomCreate);
  } catch (e) {
    refused = e;
  }
  expect(refused).toBeInstanceOf(SerdeError);
  expect([(refused as SerdeError).kind, (refused as SerdeError).path]).toEqual(["data", "starts_at"]);
});

test("meet: update clears a time with null and leaves it with a missing key", () => {
  expect(deserializeJsonText('{"starts_at":null}', RoomUpdate)).toEqual({
    title: undefined,
    starts_at: null,
    ends_at: undefined,
  });
  expect(deserializeJsonText("{}", RoomUpdate)).toEqual({ title: undefined, starts_at: undefined, ends_at: undefined });
});

test("meet: update takes null for every field", () => {
  expect(deserializeJsonText('{"title":null,"starts_at":null,"ends_at":null}', RoomUpdate)).toEqual({
    title: undefined,
    starts_at: null,
    ends_at: null,
  });
});

