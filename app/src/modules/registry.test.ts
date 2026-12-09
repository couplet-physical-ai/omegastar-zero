import { describe, expect, it } from "vitest";

import { moduleForPath } from "./registry";

const entries = [
  { id: "people", name: "People", path: "/people" },
  { id: "chat", name: "Chat", path: "/chat" },
];

describe("moduleForPath", () => {
  it.each([
    ["/people", "people"],
    ["/people/42", "people"],
    ["/chat/streams/1", "chat"],
  ])("routes %s to %s", (path, id) => {
    expect(moduleForPath(path, entries)?.id).toBe(id);
  });

  it.each(["/", "/peoplex", "/settings", ""])("leaves %s to the shell", (path) => {
    expect(moduleForPath(path, entries)).toBeUndefined();
  });
});
