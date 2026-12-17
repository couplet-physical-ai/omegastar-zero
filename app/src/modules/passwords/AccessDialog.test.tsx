// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ToastProvider } from "../../ui";
import { button, click, fakeApi, render, settle, submit, unmount } from "../../ui/form/testing";
import { AccessDialog, type Member, removalsFor } from "./AccessDialog";

const member = (id: string, extra: Partial<Member> = {}): Member => ({
  id,
  email: `${id}@example.com`,
  name: id,
  account: "registered",
  in_shared: false,
  shared_admin: false,
  ...extra,
});

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}

function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

beforeEach(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = closeDialog;
  }
  sessionStorage.clear();
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === label) ?? null;

describe("vault access", () => {
  it("offers only what applies to each account", () => {
    expect(removalsFor(member("ada", { in_shared: true, shared_admin: true }))).toEqual(["shared-admin", "shared", "account"]);
    expect(removalsFor(member("bo", { in_shared: true }))).toEqual(["shared", "account"]);
    expect(removalsFor(member("cy", { account: "invited" }))).toEqual(["account"]);
    expect(removalsFor(member("di", { account: "none" }))).toEqual([]);
  });

  it("removes someone from Shared after a plain confirm and shows the server's refusal", async () => {
    let items = [member("ada", { in_shared: true, shared_admin: true }), member("bo", { in_shared: true })];
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/passwords/members") return { status: 200, body: { shared_org_id: "org", items } };
      if (method === "DELETE" && path === "/api/v1/passwords/members/bo/shared") {
        items = [items[0] as Member, member("bo")];
        return { status: 200, body: { shared_org_id: "org", items } };
      }
      if (method === "DELETE" && path === "/api/v1/passwords/members/ada/shared-admin") {
        return { status: 409, body: { error: { code: "last_shared_admin", message: "ada@example.com is the last admin of the Shared vault", hint: "" } } };
      }
      return undefined;
    });
    let changed = 0;
    await render(
      <ToastProvider>
        <AccessDialog open onClose={() => undefined} onChanged={() => (changed += 1)} />
      </ToastProvider>,
    );
    await settle();
    expect(document.body.textContent).toContain("Shared admin");
    await click(document.querySelector('[aria-label="Change access for bo@example.com"]'));
    await click(menuItem("Remove from Shared"));
    const confirm = button(document.body, "Remove from Shared");
    expect(confirm?.className).toContain("danger");
    await submit(confirm);
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/passwords/members/bo/shared"]);
    expect(changed).toBe(1);

    await click(document.querySelector('[aria-label="Change access for ada@example.com"]'));
    await click(menuItem("Remove as Shared admin"));
    await submit(button(document.body, "Remove as admin"));
    await settle();
    expect(document.body.textContent).toContain("is the last admin of the Shared vault");
    expect(changed).toBe(1);
  });
});
