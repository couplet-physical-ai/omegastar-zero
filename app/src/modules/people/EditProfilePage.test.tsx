// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionProvider, type Me } from "../../shell/session";
import { button, click, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { NavigationProvider } from "./components";
import { EditProfilePage } from "./EditProfilePage";
import { fakePeopleApi, PHOTOS } from "./photo-testing";

const ME: Me = { id: "p1", email: "lin@example.org", name: "Lin Wu", roles: ["member"], permissions: ["people:read"], photo_url: null };

const PERSON = { id: "p1", name: "Lin Wu", email: "lin@example.org", title: "Engineer", timezone: "Europe/Lisbon", phone: "", bio: "" };

function page(me: Me = ME, navigate: (path: string) => void = () => {}) {
  return (
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <NavigationProvider navigate={navigate}>
        <EditProfilePage />
      </NavigationProvider>
    </SessionProvider>
  );
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

function profileApi(patch: (body: Record<string, unknown>) => ReturnType<typeof invalid> | { status: number; body: unknown }) {
  return fakePeopleApi(({ method, path, body }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [] } };
    if (path === "/api/me") return { status: 200, body: { id: "p1" } };
    if (method === "GET" && path === "/api/v1/people/p1") return { status: 200, body: PERSON };
    if (method === "GET" && path === "/api/v1/people/departments") return { status: 200, body: { items: [{ id: "d1", name: "Research" }] } };
    if (method === "PATCH" && path === "/api/v1/people/p1") return patch(body as Record<string, unknown>);
    if (method === "DELETE" && path === "/api/v1/people/p1/photo") {
      PHOTOS.delete("p1");
      return { status: 204 };
    }
    return undefined;
  });
}

beforeEach(() => {
  sessionStorage.clear();
  PHOTOS.clear();
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Edit my profile", () => {
  it("offers to remove my photo only when I have one", async () => {
    profileApi(() => ({ status: 200, body: PERSON }));
    const host = await render(page());
    await settle();
    expect(field(host, "name").value).toBe("Lin Wu");
    expect(button(host, "Remove photo")).toBeNull();
  });

  it("removes my photo after asking, and keeps it when I cancel", async () => {
    PHOTOS.add("p1");
    const calls = profileApi(() => ({ status: 200, body: PERSON }));
    const removals = () => calls.filter((call) => call.method === "DELETE" && call.path === "/api/v1/people/p1/photo");
    const host = await render(page());
    await settle();
    await click(button(host, "Remove photo"));
    let dialog = host.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.textContent).toContain("Remove your photo?");
    expect(dialog.textContent).toContain("Your initials show in its place.");
    await click(button(dialog, "Cancel"));
    expect(removals()).toHaveLength(0);
    expect(host.querySelector("dialog[open]")).toBeNull();

    await click(button(host, "Remove photo"));
    dialog = host.querySelector("dialog[open]") as HTMLElement;
    await submit(button(dialog, "Remove photo"));
    expect(removals()).toHaveLength(1);
    expect(host.querySelector("dialog[open]")).toBeNull();
    expect(host.textContent).toContain("Photo removed.");
    await settle();
    expect(button(host, "Remove photo")).toBeNull();
  });

  it("keeps what was typed when the save fails and shows the server's reason on its field", async () => {
    let attempt = 0;
    const calls = profileApi((body) => {
      attempt += 1;
      if (attempt === 1) return invalid("invalid_phone", "field is longer than allowed", { phone: "Use at most 80 characters" });
      return { status: 200, body: { ...PERSON, ...body } };
    });
    const host = await render(page());
    expect(field(host, "name").value).toBe("Lin Wu");
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "phone"), "+351 555 0100");
    await type(field(host, "pronouns"), "they/them");
    await submit(field(host, "phone"));

    expect(fieldError(field(host, "phone"))).toBe("Use at most 80 characters.");
    expect(field(host, "phone").value).toBe("+351 555 0100");
    expect(field(host, "pronouns").value).toBe("they/them");
    expect(storedDrafts()).toContain("they/them");

    await submit(button(host, "Save changes"));
    const sent = calls.filter((call) => call.method === "PATCH").map((call) => call.body as Record<string, unknown>);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ name: "Lin Wu", phone: "+351 555 0100", pronouns: "they/them", timezone: "Europe/Lisbon" });
    expect(sent[1]).not.toHaveProperty("department_id");
    expect(host.textContent).toContain("Profile saved.");
    expect(storedDrafts()).toBe("");
  });

  it("shows a refused department on the department, for someone with People write", async () => {
    profileApi(() => invalid("unknown_department", "no such department", { department_id: "no such department" }));
    const host = await render(page({ ...ME, permissions: ["people:read", "people:write"] }));
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "location"), "Lisbon");
    await submit(field(host, "location"));
    expect(fieldError(field(host, "departmentId"))).toBe("No such department.");
    expect(host.querySelector(".ui-form__message")).toBeNull();
  });

  it("maps an error code that names no field to its field", async () => {
    profileApi(() => invalid("invalid_status_text", "field is longer than allowed"));
    const host = await render(page());
    await type(field(host, "status_text"), "Heads down");
    await submit(field(host, "status_text"));
    expect(fieldError(field(host, "status_text"))).toBe("Field is longer than allowed.");
    expect(field(host, "status_text").value).toBe("Heads down");
  });

  it("checks the fields on the page before it sends anything", async () => {
    const calls = profileApi(() => ({ status: 200, body: PERSON }));
    const host = await render(page());
    await type(field(host, "name"), " ");
    await type(field(host, "status_text"), "x".repeat(141));
    await submit(field(host, "name"));
    expect(fieldError(field(host, "name"))).toBe("Name is required.");
    expect(fieldError(field(host, "status_text"))).toBe("Status can be at most 140 characters.");
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("opens my profile after a save, unless I left the page first", async () => {
    profileApi(() => ({ status: 200, body: PERSON }));
    const opened: string[] = [];
    let host = await render(page(ME, (path) => opened.push(path)));
    await type(field(host, "location"), "Lisbon");
    await submit(button(host, "Save changes"));
    expect(host.textContent).toContain("Profile saved.");
    await wait(700);
    expect(opened).toEqual(["/people/p1"]);
    await unmount();

    host = await render(page(ME, (path) => opened.push(path)));
    await type(field(host, "location"), "Porto");
    await submit(button(host, "Save changes"));
    expect(host.textContent).toContain("Profile saved.");
    await unmount();
    await wait(700);
    expect(opened).toEqual(["/people/p1"]);
  });

  it("refills the form after a reload", async () => {
    profileApi(() => ({ status: 200, body: PERSON }));
    let host = await render(page());
    await type(field(host, "location"), "Lisbon");
    await unmount();
    host = await render(page());
    expect(field(host, "location").value).toBe("Lisbon");
  });
});

describe("Edit my profile, loading", () => {
  it("reads my profile and the departments at once, with my id from the session", async () => {
    const calls = profileApi(() => ({ status: 200, body: PERSON }));
    const host = await render(page({ ...ME, permissions: ["people:read", "people:write"] }));
    await settle();
    const paths = calls.map((call) => call.path);
    expect(paths).not.toContain("/api/me");
    expect(paths).toContain("/api/v1/people/p1");
    expect(paths).toContain("/api/v1/people/departments");
    expect(field(host, "name").value).toBe("Lin Wu");
  });
});
