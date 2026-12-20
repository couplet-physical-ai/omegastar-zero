// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { SessionProvider, useSession } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { click, fakeApi, fieldError, render, settle, submit, type, unmount } from "../../ui/form/testing";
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

  it("does not ask about files while Drive is off", async () => {
    fakeApi(({ path }) => (path === "/api/me" ? { status: 200, body: { id: "me" } } : path === "/api/modules" ? { status: 200, body: { items: [{ id: "drive", enabled: false }] } } : undefined));
    await render(
      <ToastProvider>
        <DeletePersonDialog person={LEE} onClose={() => undefined} onDeleted={() => undefined} />
      </ToastProvider>,
    );
    await settle(20);
    expect(document.body.textContent).not.toContain("Who gets their files");
  });
});

const json = (status: number, body?: unknown) =>
  Promise.resolve({ status, contentType: "application/json", body: new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body)) });

async function openDialog() {
  const onDeleted = vi.fn();
  await render(
    <ToastProvider>
      <DeletePersonDialog person={LEE} onClose={() => undefined} onDeleted={onDeleted} />
    </ToastProvider>,
  );
  await settle(30);
  return onDeleted;
}

const deletes = (calls: { method: string; path: string }[]) => calls.filter((call) => call.method === "DELETE").map((call) => call.path);

describe("Delete person with Drive on", () => {
  const ADMIN = { id: "me", name: "Ada Admin", email: "ada@example.org", title: null };
  const SAM = { id: "p2", name: "Sam Receiver", email: "sam@example.org", title: null };

  /** A server with Drive on: the full path of each call, query included. */
  function server(answerDelete: (path: string) => { status: number; body?: unknown }) {
    const calls: { method: string; path: string }[] = [];
    useTransport({
      ...webTransport,
      request: (method, path) => {
        calls.push({ method, path });
        const bare = path.split("?")[0] ?? path;
        if (bare === "/api/me") return json(200, { id: "me" });
        if (bare === "/api/modules") return json(200, { items: [{ id: "drive", name: "Drive", enabled: true }] });
        if (bare === "/api/v1/people/me") return json(200, ADMIN);
        if (bare === "/api/v1/people/p2") return json(200, SAM);
        if (bare === "/api/v1/people" && method === "GET") return json(200, { items: [ADMIN, SAM, { ...LEE, title: null }], next_cursor: null });
        if (method === "DELETE") {
          const reply = answerDelete(path);
          return json(reply.status, reply.body);
        }
        return json(404, { error: { code: "not_found", message: "not faked" } });
      },
    });
    return calls;
  }


  it("gives the files to the admin doing the delete unless they pick someone", async () => {
    const calls = server(() => ({ status: 204 }));
    const onDeleted = await openDialog();
    expect(document.body.textContent).toContain("Who gets their files");
    expect(document.querySelector(".ui-person-chip")?.textContent).toContain("Ada Admin");
    await type(confirmField(), "Lee Leaver");
    await submit(document.querySelector("dialog form"));
    await settle();
    expect(deletes(calls)).toEqual(["/api/v1/people/p1?receiver=me"]);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("sends the person the admin picked, and never offers the person being deleted", async () => {
    const calls = server(() => ({ status: 204 }));
    await openDialog();
    const search = document.querySelector<HTMLInputElement>("input[aria-label='Who gets their files']");
    await type(search, "e");
    await settle(200);
    const options = [...document.querySelectorAll("[role=option]")].map((option) => option.textContent ?? "");
    expect(options.some((text) => text.includes("Lee Leaver"))).toBe(false);
    await click([...document.querySelectorAll("[role=option]")].find((option) => option.textContent?.includes("Sam Receiver")) ?? null);
    await type(confirmField(), "Lee Leaver");
    await submit(document.querySelector("dialog form"));
    await settle();
    expect(deletes(calls)).toEqual(["/api/v1/people/p1?receiver=p2"]);
  });

  it("shows the server's reason on the field when the receiver cannot take the files, and keeps the person", async () => {
    server(() => ({ status: 400, body: { error: { code: "drive_receiver_invalid", message: "that person cannot receive files", hint: "", fields: { receiver: "Pick an active person." } } } }));
    const onDeleted = await openDialog();
    await type(confirmField(), "Lee Leaver");
    await submit(document.querySelector("dialog form"));
    await settle();
    expect(fieldError(document.querySelector("input[aria-label='Who gets their files']"))).toBe("Pick an active person.");
    expect(onDeleted).not.toHaveBeenCalled();
  });
});


/** The dialog once the session knows the modules, as when an admin opens it from the directory. */
function Opened() {
  const { modules } = useSession();
  return modules ? <DeletePersonDialog person={LEE} onClose={() => undefined} onDeleted={() => undefined} /> : null;
}

describe("Delete person inside the shell", () => {
  it("takes the admin and the modules from the session and asks the server for neither", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/modules" ? { status: 200, body: { items: [{ id: "drive", enabled: true }] } } : path === "/api/v1/people" ? { status: 200, body: { items: [], next_cursor: null } } : undefined));
    await render(
      <ToastProvider>
        <SessionProvider me={{ id: "me", email: "ada@example.org", name: "Ada Admin", roles: ["admin"], permissions: [], photo_url: null }} onSignOut={() => Promise.resolve()}>
          <Opened />
        </SessionProvider>
      </ToastProvider>,
    );
    await settle(20);
    expect(document.body.textContent).toContain("Who gets their files");
    expect(calls.map((call) => call.path)).not.toContain("/api/me");
    // Only the session's own read of the modules.
    expect(calls.filter((call) => call.path === "/api/modules")).toHaveLength(1);
  });
});
