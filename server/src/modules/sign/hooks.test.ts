// Tests for signing-engine webhooks.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

const { authentic, news, notification, steps } = await import("./hooks.ts");

function webhook(): unknown {
  return {
    id: 7,
    title: "NDA",
    teamId: 3,
    status: "PENDING",
    recipients: [
      { id: 1, name: "Bob", email: "bob@example.net", role: "SIGNER", readStatus: "OPENED", signingStatus: "SIGNED" },
      { id: 2, name: "", email: "cy@example.net", role: "APPROVER", readStatus: "OPENED", signingStatus: "NOT_SIGNED" },
      {
        id: 3,
        name: "Dee",
        email: "dee@example.net",
        role: "SIGNER",
        readStatus: "OPENED",
        signingStatus: "REJECTED",
        rejectionReason: "Wrong amount",
      },
      { id: 4, name: "Eve", email: "eve@example.net", role: "CC", readStatus: "NOT_OPENED", signingStatus: "SIGNED" },
    ],
  };
}

describe("hooks", () => {
  test("each step is news once", () => {
    const all = steps(webhook());
    expect(all.length, "the copy is no news").toBe(3);
    const [bob, cy, dee] = all as [(typeof all)[0], (typeof all)[0], (typeof all)[0]];
    expect(cy.name).toBe("cy@example.net");
    expect(news([false, false, false], bob)).toEqual(["Signed"]);
    expect(news([true, true, false], bob)).toEqual([]);
    expect(news([false, false, false], cy)).toEqual(["Viewed"]);
    expect(news([true, false, false], cy)).toEqual([]);
    expect(news([true, false, false], dee)).toEqual(["Declined"]);
  });

  test("notifications say who did what and open the document", () => {
    const all = steps(webhook());
    const [bob, cy, dee] = all as [(typeof all)[0], (typeof all)[0], (typeof all)[0]];
    const signed = notification("Signed", bob, "NDA", 7);
    expect(signed.title).toBe("Bob signed");
    expect(signed.url).toBe("/sign/documents/7");
    const declined = notification("Declined", dee, "NDA", 7);
    expect(declined.body).toBe("Dee declined NDA: Wrong amount");
    const approver = { ...cy, role: "APPROVER" };
    expect(notification("Signed", approver, "NDA", 7).title).toBe("cy@example.net approved");
  });

  test("only the engines secret gets in", () => {
    const headers = new Headers();
    expect(authentic(headers, "s3cret")).toBe(false);
    headers.set("x-documenso-secret", "wrong");
    expect(authentic(headers, "s3cret")).toBe(false);
    headers.set("x-documenso-secret", "s3cret");
    expect(authentic(headers, "s3cret")).toBe(true);
    expect(authentic(headers, ""), "no secret, no entry").toBe(false);
  });
});
