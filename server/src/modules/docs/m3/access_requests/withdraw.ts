/**
 * Withdrawing: a requester takes back their own pending request on a page. Decided requests stay as they are,
 * and the answer is the same whether or not there was one, so withdrawing says nothing about the page.
 */

import type { AppState } from "../../../../core/index.ts";

import type { Caller } from "../../caller.ts";
import { audit, begin } from "../../db/index.ts";

/** `DELETE /pages/{id}/access-requests`: whether a pending request of the caller's was withdrawn. */
export async function withdraw(state: AppState, caller: Caller, page: string): Promise<boolean> {
  return begin(state, async (tx) => {
    const rows = (await tx
      .unsafe(
        "DELETE FROM omz.docs_access_requests " +
          "WHERE page_id = $1 AND person_id = $2 AND status = 'pending' RETURNING id",
        [page, caller.personId()],
      )
      .values()) as unknown as [string][];
    const gone = rows[0]?.[0];
    if (gone !== undefined) {
      const data: Record<string, unknown> = { page_id: page };
      await audit(tx, caller, "doc_access_request.withdrawn", `access_request:${gone}`, data);
    }
    return gone !== undefined;
  });
}
