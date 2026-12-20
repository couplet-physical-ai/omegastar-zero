// @vitest-environment jsdom
// A file nobody shows opens no new socket, as a Docs page does.
// Its room keeps the open socket for the release grace after the frame goes.
// Should that socket close in the grace, neither a retry nor an `online` nudge starts another one before the room goes.
// Unsaved changes still reconnect.
// Every wait is a latch the test opens or a fake timer it moves.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RELEASE_GRACE_MS } from "../../../../live/rooms";
import type { SocketHandlers } from "../../../../live/socket";
import type { DriveItem } from "../../types";
import { fileRooms, roomIdOf, setFileSocket } from "./room";
import { FakeRelay } from "./testing";
import { useFileRoom, type FileRoom } from "./useFileRoom";

const ME = { id: "p-1", name: "Ada Example", email: "ada@example.com" };
const ITEM = { id: "f-1", name: "Plan.pptx", can_edit: true } as DriveItem;
const ROOM = roomIdOf(ITEM.id);

let relay: FakeRelay;
/** Every socket the room started, with whether it is still open. */
let sockets: { open: boolean }[];
/** What the frame last read of its room. */
const seen: { room: FileRoom | null } = { room: null };

function Frame() {
  const room = useFileRoom(ITEM, ME, true);
  useEffect(() => void (seen.room = room), [room]);
  return null;
}

beforeEach(() => {
  // Each relay greets with a new epoch: no epoch kept from an earlier test.
  localStorage.clear();
  relay = new FakeRelay();
  sockets = [];
  seen.room = null;
  setFileSocket((id: string, h: SocketHandlers) => {
    const mine = { open: true };
    sockets.push(mine);
    const s = relay.socket(id, { ...h, closed: (code, reason) => ((mine.open = false), h.closed(code, reason)) });
    return { send: (f) => s.send(f), close: () => ((mine.open = false), s.close()) };
  });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  fileRooms.releaseAll();
  setFileSocket(null);
  relay.destroy();
});

/** Shows the file until its room is live, then hands back its doc and a way to close the frame. */
async function showFile() {
  const view = render(<Frame />);
  await waitFor(() => expect(seen.room?.state?.status).toBe("live"));
  const doc = seen.room!.live!.doc;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { doc, leave: () => act(() => view.unmount()) };
}

describe("a file nobody shows", () => {
  it("keeps its open socket for the grace, and starts no new one when it closes, on a retry or an online nudge", async () => {
    const { leave } = await showFile();
    leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(fileRooms.count()).toBe(1);
    expect(sockets).toEqual([{ open: true }]);
    relay.drop();
    dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(RELEASE_GRACE_MS - 1);
    expect(sockets).toEqual([{ open: false }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fileRooms.count()).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  it("with changes the server never confirmed: it reconnects to save them, then lets the room go", async () => {
    const { doc, leave } = await showFile();
    relay.holdStores = true;
    doc.getMap("slides").set("title", "typed just before leaving");
    leave();
    await vi.advanceTimersByTimeAsync(0);
    relay.drop();
    relay.holdStores = false;
    // The provider's first retry comes within RETRY_MS[0] plus its jitter.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toEqual([{ open: false }, { open: false }]);
    expect(relay.room(ROOM).doc.getMap("slides").get("title")).toBe("typed just before leaving");
    expect(fileRooms.count()).toBe(0);
  });
});
