import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";

import { type OmzEnv, onError } from "../../core/index.ts";
import { body } from "./body.ts";

const Thing = z.object({ name: z.string() });

function app(): Hono<OmzEnv> {
  const hono = new Hono<OmzEnv>();
  hono.onError(onError);
  hono.post("/api/v1/thing", async (c) => c.json(await body(c, Thing)));
  hono.post("/thing", async (c) => c.json(await body(c, Thing)));
  return hono;
}

async function send(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await app().request(path, { method: "POST", ...init });
  return { status: response.status, body: await response.json() };
}

describe("body", () => {
  test("accepts a body that fits", async () => {
    const answer = await send("/api/v1/thing", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "a", extra: 1 }),
    });
    expect(answer).toEqual({ status: 200, body: { name: "a" } });
  });

  test("every rejection is 400 invalid_body", async () => {
    const cases: RequestInit[] = [
      // No JSON content type.
      { body: "{}" },
      // Not JSON.
      { headers: { "content-type": "application/json" }, body: "{" },
      // JSON that does not fit the schema.
      { headers: { "content-type": "application/json" }, body: "{}" },
      // Over the body limit.
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x".repeat(3 << 20) }) },
    ];
    for (const init of cases) {
      for (const path of ["/api/v1/thing", "/thing"]) {
        const answer = await send(path, init);
        expect(answer.status).toBe(400);
        const error = (answer.body as { error: { code: string; message: unknown } }).error;
        expect(error.code).toBe("invalid_body");
        expect(error.message).toBeString();
        expect(error.message).not.toBe("");
      }
    }
  });
});
