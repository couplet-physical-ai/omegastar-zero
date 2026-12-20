import type { Context } from "hono";
import { z } from "zod";

import { type OmzEnv, queryParams, serde } from "../../../core/index.ts";

export interface UnfurlQuery {
  /** The link (at most 8192 characters) */
  url: string | null;
}

/** `struct UnfurlQuery`. */
export const UNFURL_QUERY = serde(z.object({ url: z.string().nullish() }), { name: "UnfurlQuery" }).transform(
  (q): UnfurlQuery => ({ url: q.url ?? null }),
);

/** `Query<UnfurlQuery>`. */
export function unfurlQuery(c: Context<OmzEnv>): UnfurlQuery {
  return queryParams(c, UNFURL_QUERY);
}
