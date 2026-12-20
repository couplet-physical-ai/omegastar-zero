import { afterEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ on: false, os: "macos" }));

vi.mock("@tauri-apps/api/core", () => ({
  addPluginListener: vi.fn(),
  invoke: vi.fn(),
  isTauri: () => tauri.on,
  // What Tauri's own convertFileSrc answers: a custom scheme on macOS, iOS and Linux, http://<scheme>.localhost elsewhere.
  convertFileSrc: (path: string, protocol: string) =>
    tauri.os === "windows" || tauri.os === "android"
      ? `http://${protocol}.localhost/${encodeURIComponent(path)}`
      : `${protocol}://localhost/${encodeURIComponent(path)}`,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { serverAssetUrl } from "./native";

afterEach(() => {
  tauri.on = false;
  tauri.os = "macos";
});

describe("serverAssetUrl", () => {
  it("leaves the path alone on the web", () => {
    expect(serverAssetUrl("/modules/procure/ui/remoteEntry.js?v=0.2.4")).toBe("/modules/procure/ui/remoteEntry.js?v=0.2.4");
  });

  it("goes through the omzserver scheme in the macOS, iPhone and Linux apps", () => {
    tauri.on = true;
    expect(serverAssetUrl("/modules/procure/ui/remoteEntry.js?v=0.2.4")).toBe(
      "omzserver://localhost/modules/procure/ui/remoteEntry.js?v=0.2.4",
    );
  });

  it("uses http://omzserver.localhost in the Windows and Android apps", () => {
    tauri.on = true;
    tauri.os = "windows";
    expect(serverAssetUrl("/plugins/board/1.0.0/remoteEntry.js")).toBe("http://omzserver.localhost/plugins/board/1.0.0/remoteEntry.js");
    tauri.os = "android";
    expect(serverAssetUrl("/plugins/board/1.0.0/remoteEntry.js")).toBe("http://omzserver.localhost/plugins/board/1.0.0/remoteEntry.js");
  });

  it("leaves full URLs alone", () => {
    tauri.on = true;
    expect(serverAssetUrl("https://cdn.example.com/remoteEntry.js")).toBe("https://cdn.example.com/remoteEntry.js");
  });
});
