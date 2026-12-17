// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "../../ui";
import { fakeApi, render, settle, submit, type, unmount } from "../../ui/form/testing";
import { DeletePersonDialog, deleteEntry } from "./delete-person";

const LEE = { id: "p1", name: "Lee Leaver", email: "lee@example.org", active: true };

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const confirmField = () => document.querySelector("[name='confirm']") as HTMLInputElement;
const deleteButton = () => [...document.querySelectorAll("button")].find((each) => each.textContent === "Delete person") as HTMLButtonElement;

describe("Delete person", () => {
  it("asks in an alertdialog for the name or an email, then deletes and reports it", async () => {
    const calls = fakeApi(({ method, path }) => (method === "DELETE" && path === "/api/v1/people/p1" ? { status: 204 } : undefined));
    const onDeleted = vi.fn();
    await render(
      <ToastProvider>
        <DeletePersonDialog person={LEE} onClose={() => undefined} onDeleted={onDeleted} />
      </ToastProvider>,
    );
    expect(document.querySelector("dialog")?.getAttribute("role")).toBe("alertdialog");
    expect(deleteButton().disabled).toBe(true);
    await type(confirmField(), "Lee");
    expect(deleteButton().disabled).toBe(true);
    await type(confirmField(), "LEE@example.org");
    expect(deleteButton().disabled).toBe(false);
    await type(confirmField(), "Lee Leaver");
    expect(deleteButton().disabled).toBe(false);
    await submit(document.querySelector("dialog form"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/people/p1"]);
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Lee Leaver was deleted.");
  });

  it("is never offered for yourself", () => {
    expect(deleteEntry(LEE, "p1", () => undefined)).toEqual([]);
    expect(deleteEntry(LEE, "me", () => undefined).map((entry) => ("label" in entry ? entry.label : ""))).toEqual(["Delete person…"]);
  });
});
