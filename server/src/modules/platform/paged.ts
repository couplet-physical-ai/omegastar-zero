import type { Page } from "../../core/index.ts";

/** [`Page`] with an `OpenAPI` schema: `{"items": [...], "next_cursor": "..." | null}`. */
export interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

/** `Paged::all`: a whole list, every item, no next page. */
export function pagedAll<T>(items: T[]): Paged<T> {
  return { items, next_cursor: null };
}

/** `From<Page<T>> for Paged<T>`. */
export function pagedFrom<T>(page: Page<T>): Paged<T> {
  return { items: page.items, next_cursor: page.next_cursor };
}
