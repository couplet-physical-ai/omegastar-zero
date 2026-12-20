// The path of a refusal and which error is reported, as axum 0.8.9 answered with serde_json 1.0.157,
// serde_urlencoded 0.7.1 and serde_path_to_error 0.1.20.
// The path is serde_path_to_error's, the `path: ` in front of the text, which modules turn into the `error.fields` key.
// serde stops at the first error in input order and reports the missing fields after the input's own errors.
// An unknown field is reported at its key.
// Buffered content, as in flatten and internally tagged and untagged enums, is reported where the buffering started.

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { deserializeJson, deserializeQuery, SerdeError, serde, u32, uuid } from "./index.ts";

/// `[kind, path, message]` of a refusal.
function refusal(run: () => unknown): [string, string, string] {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return [e.kind, e.path, e.message];
    throw e;
  }
  throw new Error("accepted");
}

const json = (schema: z.ZodType, text: string) => refusal(() => deserializeJson(new TextEncoder().encode(text), schema));
const query = (schema: z.ZodType, text: string) => refusal(() => deserializeQuery(text, schema));

/// `#[serde(deny_unknown_fields)] struct Invite { days: Option<u32> }` inside
/// `#[serde(deny_unknown_fields)] struct NewPerson { name: String, email: String, invite: Option<Invite> }`.
const Invite = serde(z.strictObject({ days: u32().nullish() }), { name: "Invite" });
const NewPerson = serde(z.strictObject({ name: z.string(), email: z.string(), invite: Invite.nullish() }), { name: "NewPerson" });
/// `#[serde(deny_unknown_fields)] struct Group { description: Option<String> }`.
const Group = serde(z.strictObject({ description: z.string().nullish() }), { name: "Group" });

/// `Query<List>`: `struct List { limit: Option<u32>, manager_id: Option<Uuid> }`.
const List = serde(z.object({ limit: u32().nullish(), manager_id: uuid().nullish() }), { name: "List" });
/// `Query<Options>`: `#[serde(deny_unknown_fields)] struct Options { expires_in_days: Option<u32> }`.
const Options = serde(z.strictObject({ expires_in_days: u32().nullish() }), { name: "Options" });

describe("refusal paths", () => {
  test("an unknown field is reported at its key, nested ones with their parents, wherever it stands", () => {
    expect(json(NewPerson, '{"name":"A","email":"a@b.c","nope":1}')).toEqual([
      "data",
      "nope",
      "nope: `nope` is not a known field; known fields: `name`, `email`, `invite`",
    ]);
    expect(json(NewPerson, '{"nope":1,"name":"A","email":"a@b.c"}')[1]).toBe("nope");
    expect(json(NewPerson, '{"name":"A","email":"a@b.c","invite":{"x":1}}')).toEqual([
      "data",
      "invite.x",
      "invite.x: `x` is not a known field; known fields: `days`",
    ]);
    expect(json(Group, '{"description":"d","name":"x"}')).toEqual(["data", "name", "name: `name` is not a known field; known fields: `description`"]);
    // Before the missing fields: serde stopped at the unknown key.
    expect(json(NewPerson, '{"nope":1}')[1]).toBe("nope");
    expect(json(serde(z.strictObject({}), { name: "Empty" }), '{"b":1}')).toEqual(["data", "b", "b: `b` is not a known field; this takes no fields"]);
  });

  test("the first bad member in input order answers; missing fields come last, in field order", () => {
    expect(json(NewPerson, '{"email":1,"name":2}')[1]).toBe("email");
    expect(json(NewPerson, '{"name":2,"email":1}')[1]).toBe("name");
    expect(json(NewPerson, '{"invite":{"days":"x"},"name":1}')[1]).toBe("invite.days");
    expect(json(NewPerson, '{"email":"e"}')).toEqual(["data", "", "`name` is required"]);
    expect(json(NewPerson, '{"invite":{"days":-1}}')[1]).toBe("invite.days");
    // A repeated field is refused where it repeats, after the errors before it.
    expect(json(NewPerson, '{"name":"a","name":"b","email":1}')).toEqual(["data", "", "`name` is given more than once"]);
    expect(json(NewPerson, '{"name":1,"name":"b"}')[1]).toBe("name");
  });

  test("a query answers with its first bad pair in query order", () => {
    expect(query(List, "limit=x&manager_id=zz")[1]).toBe("limit");
    expect(query(List, "manager_id=zz&limit=x")[1]).toBe("manager_id");
    expect(query(Options, "days=1")).toEqual(["data", "days", "days: `days` is not a known field; known fields: `expires_in_days`"]);
    expect(query(Options, "x=1&expires_in_days=abc")[1]).toBe("x");
    expect(query(Options, "expires_in_days=abc&x=1")[1]).toBe("expires_in_days");
    expect(query(List, "limit=1&limit=x")).toEqual(["data", "", "`limit` is given more than once"]);
    expect(query(List, "limit=x&limit=1")[1]).toBe("limit");
  });

  test("a struct read from a sequence names the index; a tuple's length error names the tuple", () => {
    const Pair = serde(z.object({ p: z.tuple([z.string(), u32()]) }), { name: "Pair" });
    expect(json(Pair, '{"p":["a"]}')).toEqual(["data", "p", "p: expected 2 elements, got 1"]);
    expect(json(Pair, '{"p":["a",1,2]}')).toEqual(["syntax", "p", "p: expected 2 elements, got 3"]);
    expect(json(NewPerson, '["A",5]')[1]).toBe("[1]");
    expect(json(NewPerson, '["A"]')).toEqual(["data", "", "expected 3 elements, got 1"]);
  });

  test("buffered content is reported where the buffering started", () => {
    const Kind = serde(
      z.discriminatedUnion("type", [z.object({ type: z.literal("text"), max: u32() }), z.object({ type: z.literal("ref"), to: z.string() })]),
      { name: "Kind" },
    );
    const Body = serde(z.object({ kinds: z.array(Kind) }), { name: "Body" });
    expect(json(Body, '{"kinds":[{"type":"text","max":1},{"type":"ref","to":5}]}')[1]).toBe("kinds[1]");
    expect(json(Body, '{"kinds":[{"type":"nope"}]}')[1]).toBe("kinds[0].type");
    expect(json(Body, '{"kinds":[["nope"]]}')[1]).toBe("kinds[0][0]");
    const Flat = serde(z.object({ id: u32(), kind: serde(Kind, { flatten: true }) }), { name: "Flat" });
    expect(json(serde(z.object({ f: Flat }), { name: "F" }), '{"f":{"id":1,"type":"ref","to":5}}')[1]).toBe("f");
  });
});
