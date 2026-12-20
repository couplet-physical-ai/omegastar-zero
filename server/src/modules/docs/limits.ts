/** The limits every docs write enforces, served by `docs.me_get` so clients check before they send. */
import { MAX_TABLE_CELLS } from "../../lib/docmodel/index.ts";

/** A page tree is at most this many levels deep; every recursive tree query stops here. */
export const MAX_DEPTH = 100;
/** Largest stored document, in bytes of its JSON. */
export const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
/** Largest comment or message body, in bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Largest request body a docs JSON route reads. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Most pages one copy creates. */
export const MAX_COPY = 500;
/** Most nodes one `docs.page_descendants` answer carries. */
export const MAX_DESCENDANTS = 500;
/** Longest page title, in characters. */
export const MAX_TITLE = 500;
/** Most pages one `docs.page_list` tree carries. */
export const MAX_TREE_PAGES = 20_000;

/** What `docs.me_get` reports (`DocsLimits`), keys in this order. */
export interface Limits {
  max_depth: number;
  max_content_bytes: number;
  max_message_bytes: number;
  max_table_cells: number;
  max_body_bytes: number;
  max_copy_pages: number;
  max_title_chars: number;
}

/** The limits this build enforces. */
export function limits(): Limits {
  return {
    max_depth: MAX_DEPTH,
    max_content_bytes: MAX_CONTENT_BYTES,
    max_message_bytes: MAX_MESSAGE_BYTES,
    max_table_cells: MAX_TABLE_CELLS,
    max_body_bytes: MAX_BODY_BYTES,
    max_copy_pages: MAX_COPY,
    max_title_chars: MAX_TITLE,
  };
}
