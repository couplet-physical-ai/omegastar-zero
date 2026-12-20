// Port of the `#[cfg(test)] mod tests` of crates/omz-connections/src/notices.rs.

import { describe, expect, test } from "bun:test";

import { nowTimestamp, uuidFromU128 } from "../../core/index.ts";
import { Kind, Notification } from "../notify/index.ts";
import { decisionNotice, requestNotice } from "./notices.ts";
import type { RequestRow } from "./rows.ts";

function request(status: string): RequestRow {
  return {
    id: uuidFromU128(1n),
    requester: uuidFromU128(2n),
    connection_id: uuidFromU128(3n),
    connection_slug: "files",
    level: "read",
    reason: "Quarterly report",
    status,
    decided_by: null,
    created_at: nowTimestamp(),
    decided_at: null,
  };
}

function data(): unknown {
  return { connection: "files", level: "read", request_id: uuidFromU128(1n) };
}

describe("notices", () => {
  test("approvers_get_the_request_with_its_id_and_thread", () => {
    const expected: Notification = {
      ...Notification.new(Kind.ConnectionRequest, "Mara asks for access", "Quarterly report", "/connections"),
      subtitle: "Files · read access",
      actor: uuidFromU128(2n),
      thread: "connections:files",
      data: data(),
    };
    const notice = requestNotice(request("pending"), "Mara", "Files");
    expect(notice).toEqual(expected);
    // serde_json's `Value` writes object keys sorted.
    expect(JSON.stringify(notice.data)).toBe(JSON.stringify(data()));
  });

  test("requesters_hear_each_decision_and_nothing_while_pending", () => {
    const ada = uuidFromU128(9n);
    for (const [status, kind] of [
      ["approved", Kind.ConnectionApproved],
      ["denied", Kind.ConnectionDenied],
    ] as const) {
      const expected: Notification = {
        ...Notification.new(kind, `Access to Files ${status}`, `Ada ${status} your read access.`, "/connections"),
        actor: ada,
        thread: "connections:files",
        data: data(),
      };
      expect(decisionNotice(request(status), ada, "Ada", "Files")).toEqual(expected);
    }
    expect(decisionNotice(request("pending"), ada, "Ada", "Files")).toBeNull();
  });
});
