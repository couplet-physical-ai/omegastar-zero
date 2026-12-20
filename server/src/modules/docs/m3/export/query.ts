/** The export query string. */

import type { Context } from "hono";
import { z } from "zod";

import { bool, type OmzEnv, queryParams, serde } from "../../../../core/index.ts";
import { Format } from "./render.ts";

export interface ExportQuery {
  /** markdown (default), html, print (standalone print-ready HTML) or zip (the subtree as markdown files) */
  format: Format | null;
  /** true: the page and its visible descendants as a `.zip` of files in `format` (at most 500 pages) */
  children: boolean | null;
}

/** `struct ExportQuery`. */
export const EXPORT_QUERY = serde(
  z.object({
    format: serde(z.enum(Format.VARIANTS), { name: "Format" }).nullish(),
    children: bool().nullish(),
  }),
  { name: "ExportQuery" },
).transform((q): ExportQuery => ({ format: q.format ?? null, children: q.children ?? null }));

/** `Query<ExportQuery>` through core's serde_urlencoded reader. */
export function exportQuery(c: Context<OmzEnv>): ExportQuery {
  return queryParams(c, EXPORT_QUERY);
}
