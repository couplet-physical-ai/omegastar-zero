import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { parseJson } from "../json.ts";
import { deserializeJson, deserializeValue, f64Num, i64, u32 } from "./index.ts";
import oracle from "./testdata/oracle-fieldkind.json" with { type: "json" };

// omz-platform's `FieldKind`: an internally tagged enum of 12 variants whose `Array` variant holds itself.
const opt = <T extends z.ZodType>(t: T) => t.nullish();
const FieldKind: z.ZodType<unknown> = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("string"), max: opt(u32()) }),
    z.object({ type: z.literal("text"), max: opt(u32()) }),
    z.object({ type: z.literal("integer"), min: opt(i64()), max: opt(i64()) }),
    z.object({ type: z.literal("number"), min: opt(f64Num()), max: opt(f64Num()) }),
    z.object({ type: z.literal("boolean") }),
    z.object({ type: z.literal("date") }),
    z.object({ type: z.literal("datetime") }),
    z.object({ type: z.literal("enum"), values: z.array(z.string()) }),
    z.object({ type: z.literal("ref"), to: z.string() }),
    z.object({ type: z.literal("person") }),
    z.object({ type: z.literal("json") }),
    z.object({ type: z.literal("array"), items: z.lazy(() => FieldKind) }),
  ])
  .meta({ serde: { name: "FieldKind" } });
const Body = z.object({ k: z.lazy(() => FieldKind) });

describe("a lazy tagged union with many variants keeps its shape at every depth", () => {
  for (const c of oracle.cases) {
    test(`${c.ex} ${c.in}`, () => {
      let body: string;
      let value: unknown = null;
      try {
        value =
          c.ex === "json" ? deserializeJson(new TextEncoder().encode(c.in), Body) : deserializeValue(parseJson(c.in), Body);
        body = "";
      } catch (error) {
        const message = (error as Error).message;
        body = c.ex === "json" ? `Failed to deserialize the JSON body into the target type: ${message}` : message;
      }
      // Accepted or refused alike (texts are zod's), and the same value.
      expect(body === "").toBe(c.body === "");
      if (c.ex === "json") expect(body.split(":")[0]).toBe(c.body.split(":")[0] as string);
      if (c.status === 200) expect(parseJson(JSON.stringify(value))).toEqual(parseJson(JSON.stringify(c.value)));
    });
  }

  test("z.json() is still a plain Value", () => {
    const value = deserializeJson(new TextEncoder().encode('{"j":{"z":[1,{"b":null}]}}'), z.object({ j: z.json() }));
    expect(JSON.stringify(value)).toBe('{"j":{"z":[1,{"b":null}]}}');
  });
});
