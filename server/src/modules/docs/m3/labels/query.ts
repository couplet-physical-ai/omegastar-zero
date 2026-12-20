/** Query strings of the label and backlink lists. */
import type { Context } from "hono";

import { z } from "zod";

import { ListQuery, type OmzEnv, parseUuid, queryParams, serde, u32, uuid } from "../../../../core/index.ts";

/** A cursor key that must be a `String` (`cursor_key::<String>()`): serde_json's texts through core's `decodeCursor`. */
export const stringKey = z.string();

/** A cursor key that must be a `Uuid` (`cursor_key::<Uuid>()`), written as `Uuid` writes it (hyphenated, lower case). */
export const uuidKey = uuid().transform((text) => parseUuid(text) as string);

/** A page of a list: `limit` and the previous page's `next_cursor`. */
export interface Paged {
  /** 1 to 200, default 50 */
  limit: number | null;
  /** `next_cursor` of the previous page */
  cursor: string | null;
}

/** `struct Paged`. */
export const PAGED = serde(z.object({ limit: u32().nullish(), cursor: z.string().nullish() }), { name: "Paged" }).transform(
  (q): Paged => ({ limit: q.limit ?? null, cursor: q.cursor ?? null }),
);

/** `struct LabelFilter`. */
export const LABEL_FILTER = serde(z.object({ q: z.string().nullish() }), { name: "LabelFilter" }).transform(
  (q): LabelFilter => ({ q: q.q ?? null }),
);

export const Paged = {
  /** `Query<Paged>`. */
  fromQuery(c: Context<OmzEnv>): Paged {
    return queryParams(c, PAGED);
  },

  /** `impl From<Paged> for ListQuery`. */
  into(paged: Paged): ListQuery {
    return new ListQuery({ limit: paged.limit ?? undefined, cursor: paged.cursor ?? undefined });
  },
};

export interface LabelFilter {
  /** Name prefix */
  q: string | null;
}

export const LabelFilter = {
  /** `LabelFilter::default()`. */
  default(): LabelFilter {
    return { q: null };
  },

  /** `Query<LabelFilter>` through core's serde_urlencoded reader. */
  fromQuery(c: Context<OmzEnv>): LabelFilter {
    return queryParams(c, LABEL_FILTER);
  },
};
