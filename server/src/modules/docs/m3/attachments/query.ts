/** Query strings of the download routes. */
import type { Context } from "hono";
import { z } from "zod";

import { bool, type OmzEnv, queryParams, serde } from "../../../../core/index.ts";

export interface ContentQuery {
  /** true: always `Content-Disposition: attachment` */
  download: boolean;
}

/** `struct ContentQuery { #[serde(default)] download: bool }`. */
export const CONTENT_QUERY = serde(z.object({ download: bool().default(false) }), { name: "ContentQuery" });

export const ContentQuery = {
  default(): ContentQuery {
    return { download: false };
  },

  /** `Query<ContentQuery>` through core's serde_urlencoded reader. */
  fromQuery(c: Context<OmzEnv>): ContentQuery {
    return queryParams(c, CONTENT_QUERY);
  },
};
