/**
 * Test harness for query structs: runs an extractor on a request with a raw query string behind core's error
 * handler.
 */
import type { Context } from "hono";
import { Hono } from "hono";

import { type OmzEnv, onError } from "../../../core/index.ts";

/** The status and the JSON body (or the error code) of `extract` on `?query`. */
export async function asked(extract: (c: Context<OmzEnv>) => unknown, query: string): Promise<[number, unknown]> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.get("/api/x", (c) => c.json(extract(c) as object));
  const response = await app.request(`/api/x?${query}`);
  const body = (await response.json()) as { error?: { code?: string } };
  return [response.status, response.status === 200 ? body : body.error?.code];
}
