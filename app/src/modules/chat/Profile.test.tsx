// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { fakeApi, fieldError, invalid, render, settle, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { EditProfile } from "./Profile";
import type { ChatState } from "./reducer";

const noop = () => undefined;

const field = (name: string) => document.querySelector(`dialog [name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Edit your profile", () => {
  const state = {
    me: 1,
    users: { 1: { user_id: 1, full_name: "Lin Wu", email: "lin@example.org", is_bot: false, timezone: "UTC" } },
    statuses: {},
    realmEmoji: {},
  } as unknown as ChatState;

  it("opens with the People profile, keeps the typed fields when People turns them down, and refills after a reload", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/me") return { status: 200, body: { id: "p1" } };
      if (method === "GET" && path === "/api/v1/people/p1") return { status: 200, body: { id: "p1", name: "Lin Wu", title: "Engineer", pronouns: "", timezone: "UTC" } };
      if (method === "PATCH") return invalid("invalid_pronouns", "pronouns were not accepted", { pronouns: "field is longer than allowed" });
      return undefined;
    });
    const page = <EditProfile state={state} rewrite={{}} onClose={noop} onStatus={() => Promise.resolve()} />;
    await render(page);
    await settle();
    expect(field("title").value).toBe("Engineer");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.querySelector("dialog .chat-photo-col .ui-field__mark")?.textContent).toBe("Optional");
    await type(field("pronouns"), "they/them");
    await submit(field("pronouns"));
    expect(fieldError(field("pronouns"))).toBe("Field is longer than allowed.");
    expect(field("pronouns").value).toBe("they/them");
    expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({ name: "Lin Wu", title: "Engineer", pronouns: "they/them" });

    await unmount();
    await render(page);
    await settle();
    expect(field("pronouns").value).toBe("they/them");
    expect(field("title").value).toBe("Engineer");
  });

  it("asks for a name before it saves", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/me" ? { status: 200, body: { id: "p1" } } : path === "/api/v1/people/p1" ? { status: 200, body: { id: "p1", name: "Lin Wu" } } : undefined));
    await render(<EditProfile state={state} rewrite={{}} onClose={noop} onStatus={() => Promise.resolve()} />);
    await settle();
    const name = document.querySelector('dialog [name="name"]') as HTMLInputElement;
    await type(name, " ");
    await submit(name);
    expect(fieldError(name)).toBe("Full name is required.");
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});
