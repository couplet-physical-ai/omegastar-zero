// Docs' shareable addresses: the https link for a space, a page or a block (what Copy link copies), on the server
// links point at (this web app's own origin).

import { shareServer } from "../host/shell";
import { docsLinkPath } from "../host/deepLink";
import type { PageRef } from "../host/omega";

export function docsWebLinkFor(ref: PageRef): string {
  return `${shareServer()}/${docsLinkPath(ref) ?? "docs"}`;
}

/** The https link of a page, or of an anchor in it (`h-<blockId>` heading, `b-<blockId>` block). */
export const docsWebLink = (spaceKey: string, pageId: string, anchor?: string | null) =>
  docsWebLinkFor({ kind: "docs.page", params: { ds: spaceKey, pg: pageId, ...(anchor ? { a: anchor } : {}) } });

/** The short link (`/docs/d/{id}`): survives moves between spaces. */
export const docsShortLink = (pageId: string) => `${shareServer()}/docs/d/${pageId}`;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
