// The platform's JSON body extractor.

import type { Context } from "hono";
import type { z } from "zod";

import { jsonBody, type OmzEnv, Rejection } from "../../core/index.ts";
import { badRequest } from "./error.ts";

/**
 * A JSON request body whose rejection answers in the shared error shape (`400 invalid_body`).
 *
 * Core's `jsonBody` reads it, as axum's `Json<T>` did. The rejection may start as `415`, `400`, `422` or `413`.
 * Every rejection becomes `400 invalid_body`, with the rejection text from Rust's `body_text()` as its message.
 */
export async function body<S extends z.ZodType>(c: Context<OmzEnv>, schema: S): Promise<z.output<S>> {
  try {
    return await jsonBody(c, schema);
  } catch (error) {
    if (error instanceof Rejection) throw badRequest("invalid_body", error.message);
    throw error;
  }
}
