// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { render, unmount } from "../../ui/form/testing";
import { InviteLinkDialog } from "./access-ui";
import type { Person } from "./types";

const LIN = { id: "p1", name: "Lin Wu", email: "lin@example.org", team_ids: [], secondary_emails: [], active: true, invite: null, timezone: "" } as unknown as Person;

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Invite link dialog", () => {
  it("marks its fields Optional, as Add person marks the same two", async () => {
    await render(<InviteLinkDialog person={LIN} open onClose={() => undefined} />);
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    const days = dialog.querySelector("select[name=expires_in_days]") as HTMLSelectElement;
    const label = days.closest(".ui-field")?.querySelector(".ui-field__label");
    expect([label?.firstChild?.textContent, label?.querySelector(".ui-field__mark")?.textContent]).toEqual(["Link works for", "Optional"]);
    const check = dialog.querySelector(".ui-check");
    expect([check?.textContent, check?.querySelector(".ui-field__mark")?.textContent]).toEqual(["Let them change the email when they joinOptional", "Optional"]);
    expect(dialog.querySelectorAll("[required]")).toHaveLength(0);
  });
});
