// Link-preview work for the blocking pool. A fetched page's head is read here when it is large.

import { type Head, head } from "./unfurl/html.ts";

export const tasks = {
  /** The preview fields of a fetched page's head. */
  unfurlHead(args: { body: Uint8Array }): Head {
    return head(args.body);
  },
};
