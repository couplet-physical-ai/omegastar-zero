// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, click, fakeApi, fieldError, render, settle, storedDrafts, submit, type, unmount } from "../../ui/form/testing";
import { ChannelBrowser, NewChannel, type NewStream } from "./Dialogs";
import type { ChatState } from "./reducer";
import { refused } from "./testing";

const nameField = () => document.querySelector('dialog [name="name"]') as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Create a channel", () => {
  it("keeps the name and choices when the chat server turns it down, shows why on the field, and Try again makes it", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/chat/users/me/subscriptions") {
        attempt += 1;
        return attempt === 1 ? refused("Invalid channel name 'ops'", "subscriptions") : { status: 200, body: { result: "success" } };
      }
      if (path === "/api/v1/chat/get_stream_id") return { status: 200, body: { result: "success", stream_id: 7 } };
      return undefined;
    });
    const created: NewStream[] = [];
    await render(<NewChannel initialText="" onCreated={(stream) => created.push(stream)} onClose={() => undefined} />);
    await type(nameField(), "ops");
    await type(document.querySelector('dialog [name="description"]'), "Operations");
    await click(document.querySelector('dialog [name="isPrivate"]'));
    await submit(nameField());

    expect(fieldError(nameField())).toBe("Invalid channel name 'ops'.");
    expect(nameField().value).toBe("ops");
    expect((document.querySelector('dialog [name="isPrivate"]') as HTMLInputElement).checked).toBe(true);
    expect(storedDrafts()).toContain("Operations");

    await submit(nameField());
    const posts = calls.filter((call) => call.method === "POST").map((call) => call.body);
    expect(posts[1]).toEqual({ subscriptions: [{ name: "ops", description: "Operations" }], invite_only: true });
    expect(created).toEqual([{ stream_id: 7, name: "ops" }]);
    expect(storedDrafts()).toBe("");
  });

  it("asks for a name before it sends anything", async () => {
    const calls = fakeApi(() => undefined);
    await render(<NewChannel initialText="" onCreated={() => undefined} onClose={() => undefined} />);
    await submit(nameField());
    expect(fieldError(nameField())).toBe("Name is required.");
    expect(calls).toHaveLength(0);
  });

  it("ends the channel list with Add new channel for people who may write to chat", async () => {
    fakeApi(() => undefined);
    const state = { streams: {}, subscriptions: {} } as unknown as ChatState;
    const browser = (
      <ChannelBrowser state={state} onClose={() => undefined} onLoad={() => Promise.resolve()} onJoin={() => Promise.resolve()} onLeave={() => Promise.resolve()} onOpen={() => undefined} />
    );
    const host = await render(<PermissionsProvider can={(permission) => permission === "chat:write"}>{browser}</PermissionsProvider>);
    await settle();
    expect(button(document.body, "Add new channel…")).not.toBeNull();
    await click(button(document.body, "Add new channel…"));
    expect(document.body.textContent).toContain("Create a channel");
    await unmount();
    host.remove();
    await render(browser);
    await settle();
    expect(button(document.body, "Add new channel…")).toBeNull();
  });
});
