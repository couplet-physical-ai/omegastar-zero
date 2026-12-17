// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { click, render, unmount } from "../../ui/form/testing";
import { ChannelActions } from "./ChannelActions";
import type { Subscription } from "./zulip";

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const sub: Subscription = { stream_id: 7, name: "ops", description: "", is_muted: false, invite_only: false };
const archiveButton = () => document.querySelector('button[aria-label="Archive channel"]');

describe("Channel header actions", () => {
  it("shows Archive to chat admins only, next to Mute and Leave", async () => {
    let archiving = 0;
    const actions = (
      <ChannelActions sub={sub} archivable onMute={() => undefined} onLeave={() => Promise.resolve()} onArchive={() => (archiving += 1)} />
    );
    await render(<PermissionsProvider can={(permission) => permission === "chat:admin"}>{actions}</PermissionsProvider>);
    expect(document.querySelector('button[aria-label="Leave"]')).not.toBeNull();
    await click(archiveButton());
    expect(archiving).toBe(1);
    await unmount();

    await render(<PermissionsProvider can={(permission) => permission === "chat:read" || permission === "chat:write"}>{actions}</PermissionsProvider>);
    expect(document.querySelector('button[aria-label="Leave"]')).not.toBeNull();
    expect(archiveButton()).toBeNull();
  });

  it("gives a chat admin Archive on a channel they are not in, and shows nothing to others there", async () => {
    const actions = <ChannelActions sub={undefined} archivable onMute={() => undefined} onLeave={() => Promise.resolve()} onArchive={() => undefined} />;
    await render(<PermissionsProvider can={(permission) => permission === "chat:admin"}>{actions}</PermissionsProvider>);
    expect(archiveButton()).not.toBeNull();
    expect(document.querySelector('button[aria-label="Leave"]')).toBeNull();
    await unmount();

    await render(actions);
    expect(document.querySelector(".chat-head-actions")).toBeNull();
  });
});
